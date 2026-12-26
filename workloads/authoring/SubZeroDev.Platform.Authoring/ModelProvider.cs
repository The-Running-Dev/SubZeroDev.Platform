using System.Text;
using Anthropic;
using Anthropic.Exceptions;
using Anthropic.Models.Messages;

namespace SubZeroDev.Platform.Authoring;

/// <summary>One side of the conversation with a model: <c>user</c> or <c>assistant</c>.</summary>
internal sealed record ModelTurn(string Role, string Text)
{
    public static ModelTurn User(string text) => new("user", text);

    public static ModelTurn Assistant(string text) => new("assistant", text);
}

internal sealed record ModelRequest(string Model, string System, IReadOnlyList<ModelTurn> Turns, int MaxTokens);

internal sealed record ModelUsage(long InputTokens, long OutputTokens);

/// <summary>What one request came to, as money settles it.</summary>
internal abstract record ModelOutcome
{
    /// <summary>The model finished, or was cut off at the output limit. Billed as reported.</summary>
    public sealed record Answered(string Text, bool Truncated, ModelUsage Usage) : ModelOutcome;

    /// <summary>The model declined. Billed as reported.</summary>
    public sealed record Refused(ModelUsage Usage) : ModelOutcome;

    /// <summary>The provider rejected the request and does not bill it.</summary>
    public sealed record Rejected(int Status) : ModelOutcome;

    /// <summary>A timeout, a dropped connection or a server error: it may have been billed.</summary>
    public sealed record Unknown : ModelOutcome;
}

/// <summary>A model provider. <see cref="SendAsync"/> puts one request on the wire and never
/// another: a retry is a new attempt with its own reservation.</summary>
internal interface IModelProvider
{
    Task<ModelOutcome> SendAsync(ModelRequest request, CancellationToken cancellationToken);
}

/// <summary>Anthropic through its official SDK, with the SDK's own retries off. The request uses no
/// tools, no prompt caching and the standard service tier, so no price modifier applies.</summary>
internal sealed class AnthropicModelProvider(AnthropicClient client) : IModelProvider
{
    public static AnthropicModelProvider Create(string apiKey, TimeSpan timeout, HttpClient? http = null)
    {
        var options = new Anthropic.Core.ClientOptions { ApiKey = apiKey, MaxRetries = 0, Timeout = timeout };
        if (http is not null)
        {
            options.HttpClient = http;
        }

        return new AnthropicModelProvider(new AnthropicClient(options));
    }

    public async Task<ModelOutcome> SendAsync(ModelRequest request, CancellationToken cancellationToken)
    {
        var parameters = new MessageCreateParams
        {
            Model = request.Model,
            MaxTokens = request.MaxTokens,
            System = request.System,
            ServiceTier = ServiceTier.StandardOnly,
            Messages = [.. request.Turns.Select(turn => turn.Role == "assistant"
                ? (MessageParam)new AssistantMessageParam { Content = turn.Text }
                : new UserMessageParam { Content = turn.Text })],
        };

        try
        {
            var message = await client.Messages.CreateStreaming(parameters, cancellationToken).Aggregate().ConfigureAwait(false);
            var usage = new ModelUsage(
                message.Usage.InputTokens + (message.Usage.CacheCreationInputTokens ?? 0) + (message.Usage.CacheReadInputTokens ?? 0),
                message.Usage.OutputTokens);
            var text = new StringBuilder();
            foreach (var block in message.Content)
            {
                if (block.TryPickText(out var part))
                {
                    text.Append(part.Text);
                }
            }

            // A stream that ended without saying why is not a finished answer.
            return message.StopReason?.Raw() switch
            {
                null => new ModelOutcome.Unknown(),
                "refusal" => new ModelOutcome.Refused(usage),
                var reason => new ModelOutcome.Answered(text.ToString(), reason == "max_tokens", usage),
            };
        }
        catch (AnthropicApiException exception) when ((int)exception.StatusCode is >= 400 and < 500)
        {
            return new ModelOutcome.Rejected((int)exception.StatusCode);
        }
        catch (Exception exception) when (!cancellationToken.IsCancellationRequested
            && exception is AnthropicException or HttpRequestException or IOException or OperationCanceledException)
        {
            return new ModelOutcome.Unknown();
        }
    }
}
