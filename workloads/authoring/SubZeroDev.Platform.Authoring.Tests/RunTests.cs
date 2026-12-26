using System.Text.Json.Nodes;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>A model that answers from a script and records what it was asked.</summary>
internal sealed class FakeModel : IModelProvider
{
    public static ModelUsage Usage { get; } = new(1000, 500);

    public List<ModelRequest> Requests { get; } = [];

    public Queue<ModelOutcome> Answers { get; } = new();

    /// <summary>What happens while a request is out.</summary>
    public Func<Task>? During { get; set; }

    public async Task<ModelOutcome> SendAsync(ModelRequest request, CancellationToken cancellationToken)
    {
        Requests.Add(request with { Turns = [.. request.Turns] });
        if (During is { } during)
        {
            await during();
        }

        return Answers.Dequeue();
    }

    public static ModelOutcome Says(string text) => new ModelOutcome.Answered(text, false, Usage);
}

/// <summary>Generation the platform pays for (AI authoring S7; scenarios A7 and A8).</summary>
public sealed class RunTests
{
    private static readonly Member Author = new("implicit-tenant", "https://issuer.test", "author-1");

    /// <summary>What the fake model's usage costs at list price, in millionths of a dollar.</summary>
    private const long Spent = (1000 * 2) + (500 * 10);

    [Fact]
    public async Task A_run_writes_checks_publishes_and_settles_at_the_reported_usage()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        // The check is faked, so the pack's campaign id must be one the run minted.
        var id = await Start(harness, model, Author);

        var view = await Advance(harness, Author, id);

        Assert.Equal("published", (string?)view["state"]);
        Assert.Equal(7, view["result"]!["publishSeq"]!.GetValue<int>());
        var request = Assert.Single(model.Requests);
        Assert.Equal(("claude-sonnet-5-6", 64_000), (request.Model, request.MaxTokens));
        Assert.Contains("A lighthouse keeper.", request.Turns[0].Text);
        var attempt = Assert.Single(await harness.Store.AttemptsAsync(id, CancellationToken.None));
        Assert.Equal(("settled", (long?)Spent), (attempt.State, attempt.Cost));
        Assert.True(attempt.Hold > 640_000);
    }

    [Fact]
    public async Task A_refused_pack_is_repaired_with_the_findings()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        harness.Game.Checks.Enqueue(Failed("ending_unreachable"));
        var id = await Start(harness, model, Author, tries: 2);

        var view = await Advance(harness, Author, id);

        Assert.Equal("published", (string?)view["state"]);
        Assert.Equal(2, model.Requests.Count);
        Assert.Equal(["user", "assistant", "user"], model.Requests[1].Turns.Select(turn => turn.Role));
        Assert.Contains("ending_unreachable", model.Requests[1].Turns[2].Text);
    }

    [Fact]
    public async Task After_three_tries_the_run_says_why_and_publishes_nothing()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        for (var i = 0; i < 3; i++)
        {
            harness.Game.Checks.Enqueue(Failed("ending_unreachable"));
        }

        var id = await Start(harness, model, Author, tries: 3);

        var view = await Advance(harness, Author, id);

        Assert.Equal(("failed", "tries_exhausted"), ((string?)view["state"], (string?)view["reason"]));
        Assert.Equal("ending_unreachable", (string?)view["result"]!["findings"]![0]!["code"]);
        Assert.Equal(3, model.Requests.Count);
        Assert.Empty(harness.Game.Published);
    }

    [Fact]
    public async Task A_question_waits_for_the_member_and_counts_as_a_try()
    {
        var model = new FakeModel();
        model.Answers.Enqueue(FakeModel.Says("""{"question":"Which century?"}"""));
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness, model, Author);

        var waiting = await Advance(harness, Author, id);
        var second = await harness.Runs.StartAsync(Author, new RunRequest("Another.", "story-graph", null), CancellationToken.None);
        await Script(model, harness, Author, id);
        var answered = await harness.Runs.AnswerAsync(Author, id, "The nineteenth.", CancellationToken.None);
        var done = await Advance(harness, Author, id);

        Assert.Equal("Which century?", (string?)waiting["question"]);
        Assert.Equal("run_in_progress", (string?)second.Body["code"]);
        Assert.Equal(200, answered.Status);
        Assert.Equal("published", (string?)done["state"]);
        Assert.Equal(2, (await harness.Store.AttemptsAsync(id, CancellationToken.None)).Count);
    }

    [Fact]
    public async Task A_refusal_by_the_model_ends_the_run()
    {
        var model = new FakeModel();
        model.Answers.Enqueue(new ModelOutcome.Refused(FakeModel.Usage));
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness, model, Author);

        var view = await Advance(harness, Author, id);

        Assert.Equal("model_refused", (string?)view["reason"]);
        Assert.Single(model.Requests);
    }

    [Theory]
    [InlineData("member_cap", 0.5, 50.0)]
    [InlineData("total_cap", 10.0, 0.5)]
    public async Task No_request_is_made_without_a_hold_that_fits(string reason, double member, double total)
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model, generation: new GenerationOptions
        {
            MemberMonthlyDollars = (decimal)member,
            TotalMonthlyDollars = (decimal)total,
        });
        var id = await Start(harness, model, Author);

        var view = await Advance(harness, Author, id);

        Assert.Equal(reason, (string?)view["reason"]);
        Assert.Empty(model.Requests);
        Assert.Empty(await harness.Store.AttemptsAsync(id, CancellationToken.None));
    }

    [Fact]
    public async Task The_owner_has_no_member_cap()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model, generation: new GenerationOptions
        {
            MemberMonthlyDollars = 0,
            OwnerIssuer = Author.Issuer,
            OwnerSubject = Author.Subject,
        });
        var id = await Start(harness, model, Author);

        Assert.Equal("published", (string?)(await Advance(harness, Author, id))["state"]);
    }

    [Fact]
    public async Task A_lost_answer_counts_the_whole_hold_and_the_next_try_has_its_own()
    {
        var model = new FakeModel();
        model.Answers.Enqueue(new ModelOutcome.Unknown());
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness, model, Author, tries: 2);

        var waiting = await Advance(harness, Author, id);
        harness.Clock.Advance(TimeSpan.FromMinutes(1));
        var done = await Advance(harness, Author, id);

        Assert.Equal("generating", (string?)waiting["state"]);
        Assert.Equal("published", (string?)done["state"]);
        var attempts = await harness.Store.AttemptsAsync(id, CancellationToken.None);
        Assert.Equal(attempts[0].Hold, attempts[0].Cost);
        Assert.Equal(Spent, attempts[1].Cost);
    }

    [Fact]
    public async Task After_a_crash_an_unsent_request_is_released_and_a_sent_one_counts_once()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness, model, Author);
        var store = harness.Store;
        var none = CancellationToken.None;
        await store.ReserveAsync(Author, id, 100, 3, null, 1_000_000, none);
        await store.MarkSentAsync(id, 1, none);
        await store.ReserveAsync(Author, id, 200, 3, null, 1_000_000, none);

        await store.RecoverAttemptsAsync(0, none);
        await store.SettleAsync(id, 1, 5, none);
        await store.RecoverAttemptsAsync(0, none);

        Assert.Equal(
            [(1L, "settled", 100L, (long?)100), (2L, "released", 200L, null)],
            await store.AttemptsAsync(id, none));
        Assert.Empty(model.Requests);
    }

    private static GameAnswer Failed(string code) =>
        FakeGame.Answer(200, $$"""{"passed":false,"findings":[{"code":"{{code}}"}]}""");

    /// <summary>Starts a run and, unless the model is already scripted to say something else, has it
    /// write a pack using an id the run was given: minting is checked for real.</summary>
    private static async Task<string> Start(Harness harness, FakeModel model, Member member, int tries = 1)
    {
        var started = await harness.Runs.StartAsync(member, new RunRequest("A lighthouse keeper.", "story-graph", null), CancellationToken.None);
        Assert.Equal(201, started.Status);
        var id = (string)started.Body["runId"]!;
        if (model.Answers.Count == 0 || model.Answers.Peek() is ModelOutcome.Unknown)
        {
            await Script(model, harness, member, id, tries);
        }

        return id;
    }

    private static async Task Script(FakeModel model, Harness harness, Member member, string id, int tries = 1)
    {
        var run = await harness.Store.FindRunAsync(member, id, CancellationToken.None);
        var minted = run!.Detail.Turns[0].Text.Split("new campaigns: ")[1].Split(',')[0];
        for (var i = 0; i < tries; i++)
        {
            var pack = new JsonObject { ["pack"] = Harness.Pack(minted) };
            model.Answers.Enqueue(FakeModel.Says("Here it is:\n```json\n" + pack.ToJsonString() + "\n```"));
        }
    }

    private static async Task<JsonNode> Advance(Harness harness, Member member, string id)
    {
        var run = await harness.Store.FindRunAsync(member, id, CancellationToken.None);
        await harness.Runs.AdvanceAsync(run!, CancellationToken.None);
        return (await harness.Runs.ViewAsync(member, id, CancellationToken.None)).Body;
    }
}
