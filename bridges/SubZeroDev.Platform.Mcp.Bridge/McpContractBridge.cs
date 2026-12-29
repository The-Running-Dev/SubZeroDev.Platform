using System.Buffers;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Mcp.Bridge;

// One contract provider, seen by Platform as a producer and the invoker of its tools. Platform has
// decided who may call before anything here runs; what is here is what a contract server does between
// that decision and its answer.
internal sealed class McpContractBridge(
    ContractTools contract,
    string endpoint,
    int maxArgumentBytes,
    IServiceProvider services,
    ICurrentPrincipal principals,
    ICurrentTenant tenants,
    ICurrentCorrelation correlations) : IToolProducer, IToolInvoker, IToolRefusalFormatter
{
    private const int MaxDepth = 1001;

    // The deepest result the SDK can still send inside its own envelope.
    private const int MaxResultDepth = 62;

    public ToolProducerName Name { get; } = new(contract.ProviderId);

    // Platform picks a producer's invoker and refusal formatter by name, so a name shared with
    // another one would send calls to the wrong component. Platform runs this at startup.
    public ValueTask<IReadOnlyCollection<ToolDefinition>> ProduceAsync(CancellationToken cancellationToken)
    {
        if (services.GetServices<IToolProducer>().Count(other => other.Name == Name) != 1
            || services.GetServices<IToolInvoker>().Count(other => other.Name == Name) != 1
            || services.GetServices<IToolRefusalFormatter>().Count(other => other.Name == Name) != 1)
        {
            throw new InvalidOperationException(
                $"More than one tool producer, invoker or refusal formatter is named '{Name}'.");
        }

        return ValueTask.FromResult<IReadOnlyCollection<ToolDefinition>>(
            [.. contract.Tools.Values.Select(tool => tool.Definition).OrderBy(tool => tool.Name.Value, StringComparer.Ordinal)]);
    }

    public async ValueTask<ToolInvocationResult> InvokeAsync(
        ToolName tool,
        IDictionary<string, JsonElement> arguments,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!contract.Tools.TryGetValue(tool, out var entry))
        {
            return Error(ErrorCodes.Internal, writes: true);
        }

        var writes = entry.Definition.Effect == ToolEffect.Write;
        if (AsObject(arguments, maxArgumentBytes) is not { } sent)
        {
            return Error(ErrorCodes.InvalidArguments, writes);
        }

        if (ValueCheck.Failures(entry.InputSchema, sent) is { } paths)
        {
            return Error(ErrorCodes.InvalidArguments, writes, paths);
        }

        var principal = principals.Current;
        var correlationId = correlations.Current.TraceId;
        // Platform checked this tool's permission and no other, so the handler is told of no other.
        var caller = new Caller(
            [entry.Definition.RequiredPermission.Value],
            principal.Kind == PrincipalKind.Anonymous ? null : principal.Id.ToString(),
            tenants.Current.Value.ToString());

        var (stopped, value) = await Bounded(
            entry.Definition.Limits!.Timeout,
            token => Produce(entry, sent, new ToolCall(correlationId, endpoint, caller, token)),
            writes,
            cancellationToken).ConfigureAwait(false);
        if (stopped is not null)
        {
            return Error(stopped, writes);
        }

        if (value.Text is null)
        {
            return Error(value.Error ?? ErrorCodes.Internal, writes);
        }

        if (Encoding.UTF8.GetByteCount(value.Text) > entry.Definition.Limits.MaxResultBytes)
        {
            return Error(ErrorCodes.ResultTooLarge, writes);
        }

        return ToolInvocationResult.Success(value.Text) with { StructuredContent = value.Result };
    }

    public ToolInvocationResult Format(ToolName tool, ToolRefusal refusal, IDictionary<string, JsonElement> arguments)
    {
        var entry = contract.Tools.GetValueOrDefault(tool);
        var writes = entry is null || entry.Definition.Effect == ToolEffect.Write;
        switch (refusal)
        {
            case ToolRefusal.InvalidArguments:
                var paths = entry is not null && AsObject(arguments, maxArgumentBytes) is { } sent
                    ? ValueCheck.Failures(entry.InputSchema, sent)
                    : null;
                return Error(ErrorCodes.InvalidArguments, writes, paths);
            case ToolRefusal.Forbidden:
                return Error(
                    principals.Current.Kind == PrincipalKind.Anonymous
                        ? ErrorCodes.AuthenticationRequired
                        : ErrorCodes.InsufficientScope,
                    writes);
            case ToolRefusal.NotEntitled:
                return Error(ErrorCodes.InsufficientScope, writes);
            case ToolRefusal.PermissionUnavailable:
            case ToolRefusal.AuditUnavailable:
            case ToolRefusal.OutcomeUnrecorded:
                return Error(ErrorCodes.UpstreamUnavailable, writes);
            default:
                return Error(ErrorCodes.Internal, writes);
        }
    }

    // The error of contract/spec/requests.md. No error of a write tool says the call may be repeated
    // when its outcome is unknown.
    private ToolInvocationResult Error(ErrorCode code, bool writes, IReadOnlyList<string>? paths = null)
    {
        var detail = new JsonObject
        {
            ["code"] = code.Code,
            ["category"] = code.Category,
            ["retryable"] = code.Retryable && (!writes || code == ErrorCodes.RateLimited),
            ["correlationId"] = correlations.Current.TraceId,
        };
        if (paths is { Count: > 0 })
        {
            detail["paths"] = new JsonArray([.. paths.Select(path => (JsonNode)path)]);
        }

        return ToolInvocationResult.Failure(new JsonObject { ["error"] = detail }.ToJsonString());
    }

    // The arguments as one object, or null when they cannot be written as JSON or are too large. The
    // size is checked before anything walks them.
    private static JsonElement? AsObject(IDictionary<string, JsonElement> arguments, int maxBytes)
    {
        var buffer = new ArrayBufferWriter<byte>();
        try
        {
            using (var writer = new Utf8JsonWriter(buffer, new JsonWriterOptions { MaxDepth = MaxDepth }))
            {
                writer.WriteStartObject();
                foreach (var (name, value) in arguments)
                {
                    writer.WritePropertyName(name);
                    value.WriteTo(writer);
                    if (writer.BytesCommitted + writer.BytesPending > maxBytes)
                    {
                        return null;
                    }
                }

                writer.WriteEndObject();
            }

            return JsonElement.Parse(buffer.WrittenSpan, new JsonDocumentOptions { MaxDepth = MaxDepth });
        }
        catch (Exception error) when (error is ArgumentException or InvalidOperationException or JsonException)
        {
            return null;
        }
    }

    private readonly record struct Produced(JsonElement Result, string? Text, ErrorCode? Error);

    private static async Task<Produced> Produce(ContractTool tool, JsonElement arguments, ToolCall call)
    {
        JsonElement result;
        try
        {
            result = await tool.Handler(arguments, call).ConfigureAwait(false);
        }
        catch (ToolException error)
        {
            return new Produced(default, null, error.Code);
        }

        try
        {
            var text = CanonicalJson.Canonicalize(result);
            return ValueCheck.Failures(tool.OutputSchema, result) is null
                ? new Produced(JsonElement.Parse(text, new JsonDocumentOptions { MaxDepth = MaxResultDepth }), text, null)
                : new Produced(default, null, ErrorCodes.Internal);
        }
        catch (Exception error) when (error is ArgumentException or JsonException)
        {
            return new Produced(default, null, ErrorCodes.Internal);
        }
    }

    // The value of the work, or why it was stopped. A caller that gives up on a read is thrown as
    // cancellation, which is how Platform expects it. A write may already have happened, so it is
    // answered instead and Platform records the call. Work that ignores its token is left behind.
    private static async Task<(ErrorCode? Stopped, Produced Value)> Bounded(
        TimeSpan limit, Func<CancellationToken, Task<Produced>> work, bool writes, CancellationToken cancel)
    {
        var started = Stopwatch.GetTimestamp();
        var stop = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        var task = Task.Run(() => work(stop.Token), CancellationToken.None);
        ErrorCode? stopped = null;
        Produced value = default;
        try
        {
            value = await task.WaitAsync(limit, cancel).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            if (!cancel.IsCancellationRequested)
            {
                stopped = (error is TimeoutException && !task.IsCompleted) || Stopwatch.GetElapsedTime(started) > limit
                    ? ErrorCodes.Timeout
                    : ErrorCodes.Internal;
            }
        }

        if (stopped is null && !cancel.IsCancellationRequested && Stopwatch.GetElapsedTime(started) > limit)
        {
            stopped = ErrorCodes.Timeout;
        }

        if (!task.IsCompleted)
        {
            _ = task.ContinueWith(
                static t => _ = t.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
        }

        if (stopped is not null || cancel.IsCancellationRequested)
        {
            try
            {
                await stop.CancelAsync().ConfigureAwait(false);
            }
            catch (Exception)
            {
                // A callback the handler registered failed. The call is already over.
            }
        }

        if (cancel.IsCancellationRequested)
        {
            if (!writes)
            {
                cancel.ThrowIfCancellationRequested();
            }

            return task.IsCompletedSuccessfully
                ? (null, await task.ConfigureAwait(false))
                : (ErrorCodes.Canceled, default);
        }

        return (stopped, value);
    }
}
