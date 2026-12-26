using System.Net;
using System.Text;
using System.Text.Json.Nodes;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>What goes on the wire to OpenAI, and what each answer is taken for.</summary>
public sealed class OpenAiTests
{
    private static readonly ModelRequest Request =
        new("gpt-6.1-terra", "Write packs.", [ModelTurn.User("A lighthouse.")], 64_000);

    [Fact]
    public async Task One_streamed_request_that_asks_for_nothing_to_be_stored()
    {
        var wire = new Wire(() => Stream("stop"));

        var answered = Assert.IsType<ModelOutcome.Answered>(await Send(wire));

        Assert.Equal(("hello", false, new ModelUsage(12, 34)), (answered.Text, answered.Truncated, answered.Usage));
        var body = JsonNode.Parse(Assert.Single(wire.Bodies))!;
        Assert.False((bool)body["store"]!);
        Assert.Equal(64_000, (int)body["max_completion_tokens"]!);
        Assert.True((bool)body["stream"]!);
        Assert.Null(body["tools"]);
    }

    [Theory]
    [InlineData("length")]
    [InlineData("content_filter")]
    public async Task A_cut_off_answer_and_a_refusal_are_told_apart(string reason)
    {
        var outcome = await Send(new Wire(() => Stream(reason)));

        Assert.True(reason == "length" ? outcome is ModelOutcome.Answered { Truncated: true } : outcome is ModelOutcome.Refused);
    }

    [Theory]
    [InlineData(401, true)]
    [InlineData(429, true)]
    [InlineData(500, false)]
    [InlineData(503, false)]
    public async Task An_error_is_not_sent_again(int status, bool rejected)
    {
        var wire = new Wire(() => new HttpResponseMessage((HttpStatusCode)status)
        {
            Content = new StringContent("""{"error":{"message":"no"}}""", Encoding.UTF8, "application/json"),
        });

        var outcome = await Send(wire);

        Assert.True(rejected ? outcome == new ModelOutcome.Rejected(status) : outcome is ModelOutcome.Unknown);
        Assert.Single(wire.Bodies);
    }

    private static async Task<ModelOutcome> Send(Wire wire)
    {
        using var http = new HttpClient(wire);
        return await new OpenAiModelProvider("sk-test", TimeSpan.FromSeconds(30), http).SendAsync(Request, CancellationToken.None);
    }

    private static HttpResponseMessage Stream(string finish)
    {
        static string Chunk(string rest) =>
            "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"gpt-6.1-terra\"," + rest + "}\n\n";
        var text = Chunk("\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hello\"},\"finish_reason\":null}]")
            + Chunk("\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"" + finish + "\"}]")
            + Chunk("\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":34,\"total_tokens\":46}")
            + "data: [DONE]\n\n";
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(text, Encoding.UTF8, "text/event-stream") };
    }

    private sealed class Wire(Func<HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<string> Bodies { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Bodies.Add(await request.Content!.ReadAsStringAsync(cancellationToken));
            return answer();
        }
    }
}
