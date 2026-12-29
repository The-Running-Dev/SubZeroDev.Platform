using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Mcp.Bridge.Tests;

/// <summary>A contract provider served by a Platform host, compared with what a contract server does.</summary>
public sealed class McpContractBridgeTests
{
    private static readonly string[] Both = ["read_note", "write_note"];

    private static Task<Harness> StartAsync(
        Provider? provider = null,
        IReadOnlyCollection<PermissionName>? grants = null,
        AuthorizationError? providerError = null,
        IReadOnlyCollection<string>? allowWrites = null) =>
        Harness.StartAsync(
            Both,
            services => services.AddMcpContractProvider(provider ?? Notes.Provider(), allowWrites ?? ["write_note"]),
            grants,
            providerError);

    private static async Task<CallToolResult> CallAsync(McpClient client, string tool, object? id = null) =>
        await client.CallToolAsync(
            tool,
            new Dictionary<string, object?> { ["id"] = id ?? "a" },
            cancellationToken: CancellationToken.None);

    private static JsonElement Error(CallToolResult result)
    {
        Assert.True(result.IsError);
        var text = Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text;
        return JsonElement.Parse(text).GetProperty("error");
    }

    private static void AssertError(CallToolResult result, ErrorCode code, bool retryable)
    {
        var error = Error(result);
        Assert.Equal(code.Code, error.GetProperty("code").GetString());
        Assert.Equal(code.Category, error.GetProperty("category").GetString());
        Assert.Equal(retryable, error.GetProperty("retryable").GetBoolean());
        Assert.NotEmpty(error.GetProperty("correlationId").GetString()!);
    }

    [Fact]
    public async Task Listed_tools_have_the_digest_of_the_descriptor()
    {
        var provider = Notes.Provider();
        await using var harness = await StartAsync(provider);
        await using var client = await harness.ConnectAsync();

        var listed = (await client.ListToolsAsync(cancellationToken: CancellationToken.None))
            .Select(tool => tool.ProtocolTool)
            .Select(tool => new VisibleTool
            {
                Name = tool.Name,
                Title = tool.Title!,
                Description = tool.Description!,
                InputSchema = tool.InputSchema,
                OutputSchema = tool.OutputSchema!.Value,
                Effect = tool.Annotations?.ReadOnlyHint == true ? Effect.Read : Effect.Write,
                Untrusted = !(tool.Meta?["subzerodev/untrusted"] is { } flag && flag.GetValueKind() == JsonValueKind.False),
            });
        var described = provider.Descriptor.GetProperty("tools").EnumerateArray().Select(tool => new VisibleTool
        {
            Name = tool.GetProperty("name").GetString()!,
            Title = tool.GetProperty("title").GetString()!,
            Description = tool.GetProperty("description").GetString()!,
            InputSchema = tool.GetProperty("inputSchema"),
            OutputSchema = tool.GetProperty("outputSchema"),
            Effect = tool.GetProperty("effect").GetString() == "read" ? Effect.Read : Effect.Write,
            Untrusted = tool.GetProperty("output").GetProperty("untrusted").GetBoolean(),
        });

        Assert.Equal(ContractDigest.Compute(described), ContractDigest.Compute(listed));
    }

    [Fact]
    public async Task Registering_a_provider_exposes_nothing()
    {
        await using var harness = await Harness.StartAsync([], services => services.AddMcpContractProvider(Notes.Provider()));
        await using var client = await harness.ConnectAsync();

        Assert.Empty(await client.ListToolsAsync(cancellationToken: CancellationToken.None));
    }

    [Fact]
    public async Task A_write_tool_is_not_supplied_unless_asked_for()
    {
        await using var harness = await StartAsync(allowWrites: []);
        await using var client = await harness.ConnectAsync();

        var tools = await client.ListToolsAsync(cancellationToken: CancellationToken.None);

        Assert.Equal("read_note", Assert.Single(tools).Name);
        var refused = await CallAsync(client, "write_note");
        Assert.True(refused.IsError);
    }

    [Fact]
    public async Task A_valid_call_returns_the_structured_result_and_tells_the_handler_who_called()
    {
        ToolCall? seen = null;
        var provider = Notes.Provider((arguments, call) =>
        {
            seen = call;
            return ValueTask.FromResult(Notes.Result($"note {arguments.GetProperty("id").GetString()}"));
        });
        await using var harness = await StartAsync(provider);
        await using var client = await harness.ConnectAsync();

        var result = await CallAsync(client, "read_note");

        Assert.NotEqual(true, result.IsError);
        Assert.Equal("note a", result.StructuredContent!.Value.GetProperty("text").GetString());
        Assert.Equal("""{"text":"note a"}""", Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text);
        Assert.Equal("platform", seen!.Endpoint);
        Assert.Equal([Harness.Read.Value], seen.Caller.Permissions);
        Assert.Contains("alice", seen.Caller.Subject, StringComparison.Ordinal);
        Assert.NotNull(seen.Caller.Tenant);
        Assert.NotEmpty(seen.CorrelationId);
        Assert.Single(harness.Audit.Received, entry => entry.Action == new AuditAction("read_note"));
    }

    [Theory]
    [InlineData(null, "authentication_required")]
    [InlineData("alice", "insufficient_scope")]
    public async Task A_denied_call_has_the_contract_error_and_never_reaches_the_handler(string? principal, string code)
    {
        var runs = 0;
        var provider = Notes.Provider((_, _) =>
        {
            runs++;
            return ValueTask.FromResult(Notes.Result("no"));
        });
        await using var harness = await StartAsync(provider, grants: []);
        await using var client = await harness.ConnectAsync(principal);

        var error = Error(await CallAsync(client, "read_note"));

        Assert.Equal(code, error.GetProperty("code").GetString());
        Assert.False(error.GetProperty("retryable").GetBoolean());
        Assert.Equal(0, runs);
        Assert.Single(harness.Audit.Received, entry => entry.Action == new AuditAction("read_note"));
    }

    [Theory]
    [InlineData("read_note", true)]
    [InlineData("write_note", false)]
    public async Task A_permission_provider_that_is_down_is_an_upstream_failure(string tool, bool retryable)
    {
        await using var harness = await StartAsync(
            providerError: AuthorizationError.ProviderUnavailable(new PermissionProviderName("bridge-tests")));
        await using var client = await harness.ConnectAsync();

        AssertError(await CallAsync(client, tool), ErrorCodes.UpstreamUnavailable, retryable);
    }

    [Theory]
    [InlineData(5, "/id")]
    [InlineData("abcdefghijklmnopqrstuvwxyz0123456789", "/id")]
    public async Task Arguments_outside_the_schema_are_refused_with_their_paths(object id, string path)
    {
        var runs = 0;
        var provider = Notes.Provider((_, _) =>
        {
            runs++;
            return ValueTask.FromResult(Notes.Result("no"));
        });
        await using var harness = await StartAsync(provider);
        await using var client = await harness.ConnectAsync();

        var result = await CallAsync(client, "read_note", id);

        AssertError(result, ErrorCodes.InvalidArguments, retryable: false);
        Assert.Equal(path, Error(result).GetProperty("paths")[0].GetString());
        Assert.Equal(0, runs);
    }

    [Theory]
    [InlineData("read_note", true)]
    [InlineData("write_note", false)]
    public async Task A_call_over_its_time_limit_times_out_and_a_write_is_not_retryable(string tool, bool retryable)
    {
        var stopped = new TaskCompletionSource();
        var provider = Notes.Provider(
            async (_, call) =>
            {
                call.CancellationToken.Register(() => stopped.TrySetResult());
                await Task.Delay(Timeout.Infinite, call.CancellationToken);
                return Notes.Result("never");
            },
            timeoutMs: 200);
        await using var harness = await StartAsync(provider);
        await using var client = await harness.ConnectAsync();

        AssertError(await CallAsync(client, tool), ErrorCodes.Timeout, retryable);
        await stopped.Task.WaitAsync(TimeSpan.FromSeconds(10));
    }

    // Sent as JSON-RPC: the SDK's own client does not send notifications/cancelled
    // (modelcontextprotocol/csharp-sdk#1365).
    private static async Task<(string Session, CancellationTokenSource Abandon, Task<HttpResponseMessage> Call)> BeginAsync(
        HttpClient http, string tool, Task started)
    {
        using var initialized = await http.SendAsync(Harness.JsonRpc(null, new
        {
            jsonrpc = "2.0",
            id = 1,
            method = "initialize",
            @params = new
            {
                protocolVersion = "2025-06-18",
                capabilities = new { },
                clientInfo = new { name = "bridge-test", version = "1.0" },
            },
        }));
        var session = Assert.Single(initialized.Headers.GetValues("Mcp-Session-Id"));
        using var ready = await http.SendAsync(
            Harness.JsonRpc(session, new { jsonrpc = "2.0", method = "notifications/initialized" }));

        var abandon = new CancellationTokenSource();
        var call = http.SendAsync(
            Harness.JsonRpc(session, new
            {
                jsonrpc = "2.0",
                id = 2,
                method = "tools/call",
                @params = new { name = tool, arguments = new { id = "a" } },
            }),
            HttpCompletionOption.ResponseHeadersRead,
            abandon.Token);
        await started.WaitAsync(TimeSpan.FromSeconds(10));
        return (session, abandon, call);
    }

    private static async Task CancelAsync(HttpClient http, string session, bool endSession)
    {
        using var request = endSession
            ? new HttpRequestMessage(HttpMethod.Delete, "/mcp") { Headers = { { "Mcp-Session-Id", session } } }
            : Harness.JsonRpc(
                session, new { jsonrpc = "2.0", method = "notifications/cancelled", @params = new { requestId = 2 } });
        using var cancelled = await http.SendAsync(request);
    }

    private static async Task DropAsync(CancellationTokenSource abandon, Task<HttpResponseMessage> call)
    {
        await abandon.CancelAsync();
        try
        {
            using var response = await call;
        }
        catch (Exception error) when (error is OperationCanceledException or HttpRequestException)
        {
        }
    }

    private static async Task<IReadOnlyList<AuditEvent>> RecordsAsync(Harness harness, string tool)
    {
        for (var attempt = 0; attempt < 200; attempt++)
        {
            var records = harness.Audit.Received.Where(entry => entry.Action == new AuditAction(tool)).ToList();
            if (records.Count > 0)
            {
                return records;
            }

            await Task.Delay(50);
        }

        return [];
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task A_cancelled_write_is_recorded_whether_or_not_the_handler_stops(bool ignoresToken, bool endSession)
    {
        var started = new TaskCompletionSource();
        var release = new TaskCompletionSource();
        var provider = Notes.Provider(async (_, call) =>
        {
            started.TrySetResult();
            await (ignoresToken ? release.Task : release.Task.WaitAsync(call.CancellationToken));
            return Notes.Result("written");
        });
        await using var harness = await StartAsync(provider);
        using var http = harness.NewHttpClient("alice");
        var (session, abandon, call) = await BeginAsync(http, "write_note", started.Task);

        await CancelAsync(http, session, endSession);

        var record = Assert.Single(await RecordsAsync(harness, "write_note"));
        Assert.Equal(AuditOutcome.Failed, record.Outcome);
        release.TrySetResult();
        await DropAsync(abandon, call);
    }

    [Fact]
    public async Task Cancelling_a_read_cancels_the_handler_and_records_nothing()
    {
        var started = new TaskCompletionSource();
        var stopped = new TaskCompletionSource();
        var finished = new TaskCompletionSource();
        var provider = Notes.Provider(async (_, call) =>
        {
            call.CancellationToken.Register(() => stopped.TrySetResult());
            started.TrySetResult();
            await Task.Delay(Timeout.Infinite, call.CancellationToken);
            return Notes.Result("never");
        });
        await using var harness = await Harness.StartAsync(Both, services =>
        {
            services.AddMcpContractProvider(provider);
            services.AddMcpServer().WithRequestFilters(filters => filters.AddCallToolFilter(next => async (context, token) =>
            {
                try
                {
                    return await next(context, token);
                }
                finally
                {
                    finished.TrySetResult();
                }
            }));
        });
        using var http = harness.NewHttpClient("alice");
        var (session, abandon, call) = await BeginAsync(http, "read_note", started.Task);

        await CancelAsync(http, session, endSession: false);

        await stopped.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await finished.Task.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.DoesNotContain(harness.Audit.Received, entry => entry.Action == new AuditAction("read_note"));
        await DropAsync(abandon, call);
    }

    [Fact]
    public async Task A_native_tool_that_finishes_after_the_caller_left_is_recorded()
    {
        var started = new TaskCompletionSource();
        var release = new TaskCompletionSource();
        var native = new Native("native", "read_note", async () =>
        {
            started.TrySetResult();
            await release.Task;
            return ToolInvocationResult.Success("done");
        });
        await using var harness = await Harness.StartAsync(Both, native.Register);
        using var http = harness.NewHttpClient("alice");
        var (session, abandon, call) = await BeginAsync(http, "read_note", started.Task);

        await CancelAsync(http, session, endSession: false);
        release.SetResult();

        Assert.Equal(AuditOutcome.Allowed, Assert.Single(await RecordsAsync(harness, "read_note")).Outcome);
        await DropAsync(abandon, call);
    }

    [Fact]
    public async Task A_result_over_the_size_limit_is_not_sent()
    {
        await using var harness = await StartAsync(Notes.Provider(maxResultBytes: 8));
        await using var client = await harness.ConnectAsync();

        var result = await CallAsync(client, "read_note");

        AssertError(result, ErrorCodes.ResultTooLarge, retryable: false);
        Assert.Null(result.StructuredContent);
    }

    [Theory]
    [InlineData("throws", "internal")]
    [InlineData("wrong shape", "internal")]
    [InlineData("tool error", "rate_limited")]
    public async Task A_handler_failure_is_a_contract_error_that_leaks_nothing(string failure, string code)
    {
        var provider = Notes.Provider((_, _) => failure switch
        {
            "throws" => throw new InvalidOperationException("secret detail"),
            "wrong shape" => ValueTask.FromResult(JsonSerializer.SerializeToElement(new { secret = "secret detail" })),
            _ => throw new ToolException(ErrorCodes.RateLimited),
        });
        await using var harness = await StartAsync(provider);
        await using var client = await harness.ConnectAsync();

        var result = await CallAsync(client, "read_note");

        Assert.Equal(code, Error(result).GetProperty("code").GetString());
        Assert.DoesNotContain("secret", Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Two_providers_are_served_side_by_side()
    {
        await using var harness = await Harness.StartAsync(
            ["read_note", "other_read_note"],
            services => services
                .AddMcpContractProvider(Notes.Provider())
                .AddMcpContractProvider(Notes.Provider(
                    (_, _) => ValueTask.FromResult(Notes.Result("other")), id: "other", prefix: "other_")));
        await using var client = await harness.ConnectAsync();

        var first = await CallAsync(client, "read_note");
        var second = await CallAsync(client, "other_read_note");

        Assert.Equal("note a", first.StructuredContent!.Value.GetProperty("text").GetString());
        Assert.Equal("other", second.StructuredContent!.Value.GetProperty("text").GetString());
    }

    [Theory]
    [InlineData("""{"type":"object","properties":{"id":{"type":"string","format":"uuid"}}}""")]
    [InlineData("""{"type":"string"}""")]
    public void A_schema_outside_the_profile_is_refused(string schema)
    {
        var provider = new Provider
        {
            Descriptor = Notes.Descriptor("notes", Notes.Tool("read_note", "read", "Sample.Notes.Read", input: schema)),
            Handlers = Notes.Provider().Handlers,
        };

        Assert.Throws<ArgumentException>(() => new ServiceCollection().AddMcpContractProvider(provider));
    }

    [Theory]
    [InlineData("""{"contractVersion":"2.0","provider":{"id":"notes","title":"Notes"},"tools":[]}""")]
    [InlineData("""{"contractVersion":"1.0","provider":{"id":"notes","title":"Notes"},"tools":[],"extra":1}""")]
    [InlineData("[]")]
    public void A_descriptor_that_is_not_contract_1_0_is_refused(string descriptor)
    {
        var provider = new Provider { Descriptor = JsonElement.Parse(descriptor) };

        Assert.Throws<ArgumentException>(() => new ServiceCollection().AddMcpContractProvider(provider));
    }

    [Fact]
    public void A_missing_handler_a_repeated_name_and_an_unknown_write_are_refused()
    {
        var tool = Notes.Tool("read_note", "read", "Sample.Notes.Read");
        var missing = new Provider { Descriptor = Notes.Descriptor("notes", tool) };
        var repeated = new Provider
        {
            Descriptor = Notes.Descriptor("notes", tool, tool),
            Handlers = Notes.Provider().Handlers,
        };

        Assert.Throws<ArgumentException>(() => new ServiceCollection().AddMcpContractProvider(missing));
        Assert.Throws<ArgumentException>(() => new ServiceCollection().AddMcpContractProvider(repeated));
        Assert.Throws<ArgumentException>(() => new ServiceCollection().AddMcpContractProvider(Notes.Provider(), ["read_note"]));
    }

    [Theory]
    [InlineData(null, "authentication_required")]
    [InlineData("alice", "insufficient_scope")]
    public async Task A_denied_caller_learns_nothing_about_bad_arguments(string? principal, string code)
    {
        await using var harness = await StartAsync(grants: []);
        await using var client = await harness.ConnectAsync(principal);

        var error = Error(await CallAsync(client, "read_note", 5));

        Assert.Equal(code, error.GetProperty("code").GetString());
        Assert.False(error.TryGetProperty("paths", out _));
        var record = Assert.Single(harness.Audit.Received, entry => entry.Action == new AuditAction("read_note"));
        Assert.Equal(AuditOutcome.Denied, record.Outcome);
    }

    [Fact]
    public async Task An_allowed_callers_bad_arguments_are_recorded()
    {
        await using var harness = await StartAsync();
        await using var client = await harness.ConnectAsync();

        AssertError(await CallAsync(client, "read_note", 5), ErrorCodes.InvalidArguments, retryable: false);

        var record = Assert.Single(harness.Audit.Received, entry => entry.Action == new AuditAction("read_note"));
        Assert.Equal(AuditOutcome.Failed, record.Outcome);
    }

    [Theory]
    [InlineData(65536, 100_000)]
    [InlineData(100, 200)]
    public async Task Arguments_over_the_size_limit_are_refused_before_they_are_checked(int limit, int length)
    {
        var runs = 0;
        var provider = Notes.Provider((_, _) =>
        {
            runs++;
            return ValueTask.FromResult(Notes.Result("no"));
        });
        await using var harness = await Harness.StartAsync(
            Both, services => services.AddMcpContractProvider(provider, maxArgumentBytes: limit));
        await using var client = await harness.ConnectAsync();

        var result = await CallAsync(client, "read_note", new string('a', length));

        AssertError(result, ErrorCodes.InvalidArguments, retryable: false);
        Assert.False(Error(result).TryGetProperty("paths", out _));
        Assert.Equal(0, runs);
    }

    [Theory]
    [InlineData(61, false)]
    [InlineData(62, true)]
    [InlineData(100, true)]
    public async Task A_result_nested_too_deep_to_send_is_an_internal_error(int arrays, bool refused)
    {
        const string open = """{"type":"object","additionalProperties":false,"required":["tree"],"properties":{"tree":{}}}""";
        var nested = JsonElement.Parse(
            "{\"tree\":" + new string('[', arrays) + new string(']', arrays) + "}",
            new JsonDocumentOptions { MaxDepth = 1000 });
        var provider = new Provider
        {
            Descriptor = Notes.Descriptor("notes", Notes.Tool("read_note", "read", "Sample.Notes.Read", output: open)),
            Handlers = new Dictionary<string, ToolHandler> { ["read_note"] = (_, _) => ValueTask.FromResult(nested) },
        };
        await using var harness = await Harness.StartAsync(Both[..1], services => services.AddMcpContractProvider(provider));
        await using var client = await harness.ConnectAsync();

        var result = await CallAsync(client, "read_note");

        if (refused)
        {
            AssertError(result, ErrorCodes.Internal, retryable: false);
        }
        else
        {
            Assert.NotEqual(true, result.IsError);
        }
    }

    [Fact]
    public async Task A_tool_that_requires_a_feature_nobody_grants_is_refused()
    {
        await using var harness = await Harness.StartAsync(
            Both,
            services => services.AddMcpContractProvider(
                Notes.Provider(),
                requiredFeatures: new Dictionary<string, FeatureName> { ["read_note"] = new("Sample.Notes") }));
        await using var client = await harness.ConnectAsync();

        AssertError(await CallAsync(client, "read_note"), ErrorCodes.InsufficientScope, retryable: false);
    }

    [Theory]
    [InlineData(null, "read_note", true)]
    [InlineData(null, "write_note", false)]
    [InlineData("alice", "read_note", true)]
    [InlineData("alice", "write_note", false)]
    public async Task A_call_that_cannot_be_recorded_is_an_upstream_failure(string? principal, string tool, bool retryable)
    {
        await using var harness = await StartAsync();
        await using var client = await harness.ConnectAsync(principal);
        harness.Audit.Failing = true;

        AssertError(await CallAsync(client, tool), ErrorCodes.UpstreamUnavailable, retryable);
    }

    [Theory]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    [InlineData(false, false, true)]
    public async Task A_name_shared_with_another_component_stops_startup(bool producer, bool invoker, bool formatter)
    {
        var native = new Native("notes", "native_note", () => Task.FromResult(ToolInvocationResult.Success("native")));

        await Assert.ThrowsAsync<InvalidOperationException>(() => Harness.StartAsync(Both, services =>
        {
            if (producer)
            {
                services.AddSingleton<IToolProducer>(native);
            }

            if (invoker)
            {
                services.AddSingleton<IToolInvoker>(native);
            }

            if (formatter)
            {
                services.AddSingleton<IToolRefusalFormatter>(native);
            }

            services.AddMcpContractProvider(Notes.Provider());
        }));
    }

    [Fact]
    public async Task Two_providers_with_one_id_stop_startup()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() => Harness.StartAsync(
            Both,
            services => services
                .AddMcpContractProvider(Notes.Provider())
                .AddMcpContractProvider(Notes.Provider(prefix: "other_"))));
    }

    [Fact]
    public void A_feature_for_a_tool_the_provider_does_not_have_is_refused()
    {
        var features = new Dictionary<string, FeatureName> { ["missing"] = new("Sample.Notes") };

        Assert.Throws<ArgumentException>(
            () => new ServiceCollection().AddMcpContractProvider(Notes.Provider(), requiredFeatures: features));
    }

    private sealed class Native(string producer, string tool, Func<Task<ToolInvocationResult>> run)
        : IToolProducer, IToolInvoker, IToolRefusalFormatter
    {
        public ToolProducerName Name { get; } = new(producer);

        internal void Register(IServiceCollection services)
        {
            services.AddSingleton<IToolProducer>(this);
            services.AddSingleton<IToolInvoker>(this);
        }

        public ValueTask<IReadOnlyCollection<ToolDefinition>> ProduceAsync(CancellationToken cancellationToken) =>
            ValueTask.FromResult<IReadOnlyCollection<ToolDefinition>>(
                [new ToolDefinition(new ToolName(tool), "Native.", JsonElement.Parse(Notes.Input), Harness.Read, null)]);

        public async ValueTask<ToolInvocationResult> InvokeAsync(
            ToolName name, IDictionary<string, JsonElement> arguments, CancellationToken cancellationToken) =>
            await run();

        public ToolInvocationResult Format(ToolName name, ToolRefusal refusal, IDictionary<string, JsonElement> arguments) =>
            ToolInvocationResult.Failure("native");
    }
}
