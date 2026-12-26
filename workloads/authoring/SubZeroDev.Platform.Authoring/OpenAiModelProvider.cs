using System.ClientModel;
using System.ClientModel.Primitives;
using System.Text;
using OpenAI;
using OpenAI.Chat;

namespace SubZeroDev.Platform.Authoring;

/// <summary>OpenAI through its official SDK, with the SDK's own retries off. Only a member's own key
/// is used with it.</summary>
internal sealed class OpenAiModelProvider(string apiKey, TimeSpan timeout, HttpClient http, Uri? endpoint = null) : IModelProvider
{
    public async Task<ModelOutcome> SendAsync(ModelRequest request, CancellationToken cancellationToken)
    {
        var options = new OpenAIClientOptions
        {
            NetworkTimeout = timeout,
            RetryPolicy = new ClientRetryPolicy(maxRetries: 0),
            Transport = new HttpClientPipelineTransport(http),
        };
        if (endpoint is not null)
        {
            options.Endpoint = endpoint;
        }

        var client = new ChatClient(request.Model, new ApiKeyCredential(apiKey), options);
        ChatMessage[] messages =
        [
            new SystemChatMessage(request.System),
            .. request.Turns.Select(turn => turn.Role == "assistant"
                ? (ChatMessage)new AssistantChatMessage(turn.Text)
                : new UserChatMessage(turn.Text)),
        ];

        try
        {
            var text = new StringBuilder();
            ChatFinishReason? finish = null;
            var refused = false;
            var usage = new ModelUsage(0, 0);
            await foreach (var update in client.CompleteChatStreamingAsync(
                messages,
                new ChatCompletionOptions { MaxOutputTokenCount = request.MaxTokens, StoredOutputEnabled = false },
                cancellationToken).ConfigureAwait(false))
            {
                foreach (var part in update.ContentUpdate)
                {
                    text.Append(part.Text);
                }

                refused |= !string.IsNullOrEmpty(update.RefusalUpdate);
                finish = update.FinishReason ?? finish;
                if (update.Usage is { } reported)
                {
                    usage = new ModelUsage(reported.InputTokenCount, reported.OutputTokenCount);
                }
            }

            // A stream that ended without saying why is not a finished answer.
            return finish switch
            {
                null => new ModelOutcome.Unknown(),
                ChatFinishReason.ContentFilter => new ModelOutcome.Refused(usage),
                _ when refused => new ModelOutcome.Refused(usage),
                var reason => new ModelOutcome.Answered(text.ToString(), reason == ChatFinishReason.Length, usage),
            };
        }
        catch (ClientResultException exception) when (exception.Status is >= 400 and < 500)
        {
            return new ModelOutcome.Rejected(exception.Status);
        }
        catch (Exception exception) when (!cancellationToken.IsCancellationRequested
            && exception is ClientResultException or HttpRequestException or IOException or OperationCanceledException
                or System.Text.Json.JsonException or AggregateException)
        {
            return new ModelOutcome.Unknown();
        }
    }
}

/// <summary>A provider for one member's key.</summary>
internal interface IMemberModelProviders
{
    IModelProvider For(string provider, string apiKey);
}

internal sealed class MemberModelProviders(GenerationOptions options) : IMemberModelProviders, IDisposable
{
    // One connection pool for every member's key. The SDKs bound each request's time.
    private readonly HttpClient http = new(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        Timeout = System.Threading.Timeout.InfiniteTimeSpan,
    };

    public IModelProvider For(string provider, string apiKey) =>
        provider == Providers.OpenAi
            ? new OpenAiModelProvider(apiKey, options.RequestTimeout, http)
            : AnthropicModelProvider.Create(apiKey, options.RequestTimeout, http);

    public void Dispose() => http.Dispose();
}
