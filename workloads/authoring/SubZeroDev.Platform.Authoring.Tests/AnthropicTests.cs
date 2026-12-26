using System.Net;
using System.Text;
using System.Text.Json.Nodes;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>What goes on the wire to Anthropic, and how each answer settles (scenario A8).</summary>
public sealed class AnthropicTests
{
    private static readonly ModelRequest Request =
        new("claude-sonnet-5-6", "Write packs.", [ModelTurn.User("A lighthouse.")], 64_000);

    [Fact]
    public async Task One_streamed_request_on_the_standard_tier_with_no_tools()
    {
        var wire = new Wire(_ => Task.FromResult(Stream("end_turn")));

        var outcome = await Send(wire);

        var answered = Assert.IsType<ModelOutcome.Answered>(outcome);
        Assert.Equal(("hello", false, new ModelUsage(12, 34)), (answered.Text, answered.Truncated, answered.Usage));
        var body = JsonNode.Parse(Assert.Single(wire.Bodies))!;
        Assert.Equal("standard_only", (string?)body["service_tier"]);
        Assert.Equal(64_000, (int)body["max_tokens"]!);
        Assert.True((bool)body["stream"]!);
        Assert.Null(body["tools"]);
        Assert.DoesNotContain("cache_control", wire.Bodies[0]);
    }

    [Theory]
    [InlineData("max_tokens")]
    [InlineData("refusal")]
    public async Task A_cut_off_answer_and_a_refusal_are_told_apart(string reason)
    {
        var outcome = await Send(new Wire(_ => Task.FromResult(Stream(reason))));

        Assert.True(reason == "refusal" ? outcome is ModelOutcome.Refused : outcome is ModelOutcome.Answered { Truncated: true });
    }

    [Theory]
    [InlineData(500)]
    [InlineData(529)]
    public async Task A_server_error_is_unknown_and_is_not_sent_again(int status)
    {
        var wire = new Wire(_ => Task.FromResult(Error(status)));

        Assert.IsType<ModelOutcome.Unknown>(await Send(wire));
        Assert.Single(wire.Bodies);
    }

    [Fact]
    public async Task A_timeout_is_unknown_and_is_not_sent_again()
    {
        var wire = new Wire(async token =>
        {
            await Task.Delay(TimeSpan.FromSeconds(30), token);
            return Error(500);
        });

        Assert.IsType<ModelOutcome.Unknown>(await Send(wire, TimeSpan.FromMilliseconds(200)));
        Assert.Single(wire.Bodies);
    }

    [Theory]
    [InlineData(400)]
    [InlineData(401)]
    [InlineData(429)]
    public async Task A_rejection_is_not_billed_and_is_not_sent_again(int status)
    {
        var wire = new Wire(_ => Task.FromResult(Error(status)));

        Assert.Equal(new ModelOutcome.Rejected(status), await Send(wire));
        Assert.Single(wire.Bodies);
    }

    private static Task<ModelOutcome> Send(Wire wire, TimeSpan? timeout = null) =>
        AnthropicModelProvider.Create("test-key", timeout ?? TimeSpan.FromSeconds(30), new HttpClient(wire))
            .SendAsync(Request, CancellationToken.None);

    private static HttpResponseMessage Error(int status) => new((HttpStatusCode)status)
    {
        Content = new StringContent(
            """{"type":"error","error":{"type":"api_error","message":"no"}}""", Encoding.UTF8, "application/json"),
    };

    private static HttpResponseMessage Stream(string stopReason)
    {
        var events = new (string Name, string Data)[]
        {
            ("message_start", """{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-5-6","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":1}}}"""),
            ("content_block_start", """{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"""),
            ("content_block_delta", """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}"""),
            ("content_block_stop", """{"type":"content_block_stop","index":0}"""),
            ("message_delta", $$$"""{"type":"message_delta","delta":{"stop_reason":"{{{stopReason}}}","stop_sequence":null},"usage":{"output_tokens":34}}"""),
            ("message_stop", """{"type":"message_stop"}"""),
        };
        var text = string.Concat(events.Select(e => $"event: {e.Name}\ndata: {e.Data}\n\n"));
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(text, Encoding.UTF8, "text/event-stream"),
        };
    }

    private sealed class Wire(Func<CancellationToken, Task<HttpResponseMessage>> answer) : HttpMessageHandler
    {
        public List<string> Bodies { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Bodies.Add(await request.Content!.ReadAsStringAsync(cancellationToken));
            return await answer(cancellationToken);
        }
    }
}
