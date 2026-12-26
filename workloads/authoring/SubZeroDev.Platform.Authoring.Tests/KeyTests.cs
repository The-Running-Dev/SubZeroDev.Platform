namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>A member's own keys (AI authoring S9; scenario A14).</summary>
public sealed class KeyTests
{
    private const string Secret = "sk-member-0123456789";

    private static readonly Member Author = new("implicit-tenant", "https://issuer.test", "author-1");

    private static readonly CancellationToken None = CancellationToken.None;

    [Fact]
    public async Task A_stored_key_is_sealed_to_its_member_provider_and_version()
    {
        await using var harness = await Harness.StartAsync();

        await harness.Keys.SetAsync(Author, "anthropic", Secret, None);

        var stored = Assert.Single(await harness.Keys.ListAsync(Author, None));
        Assert.DoesNotContain(Secret, stored.Sealed);
        var vault = new KeyVault(new byte[32]);
        var use = new KeyUse(stored.Provider, stored.Version);
        Assert.Equal(Secret, vault.Unseal(stored.Sealed, Author, use));
        Assert.Null(vault.Unseal(stored.Sealed, Author with { Subject = "author-2" }, use));
        Assert.Null(vault.Unseal(stored.Sealed, Author, use with { Provider = "openai" }));
        Assert.Null(vault.Unseal(stored.Sealed, Author, use with { Version = "other" }));
        Assert.Empty(await harness.Keys.ListAsync(Author with { Subject = "author-2" }, None));
    }

    [Theory]
    [InlineData("mistral", Secret)]
    [InlineData("anthropic", "short")]
    [InlineData("anthropic", "has a space in it")]
    public async Task Only_a_key_for_a_known_provider_is_taken(string provider, string key)
    {
        await using var harness = await Harness.StartAsync();

        Assert.Equal(400, (await harness.Keys.SetAsync(Author, provider, key, None)).Status);
        Assert.Empty(await harness.Keys.ListAsync(Author, None));
    }

    [Theory]
    [InlineData("anthropic", "claude-sonnet-5-6")]
    [InlineData("openai", "gpt-6.1-terra")]
    public async Task A_run_on_the_members_key_holds_no_money_and_never_calls_the_owners_account(string provider, string model)
    {
        var owner = new FakeModel();
        var mine = new FakeMemberModels();
        mine.Model.Answers.Enqueue(new ModelOutcome.Refused(FakeModel.Usage));
        await using var harness = await Harness.StartAsync(
            model: owner, memberModels: mine, generation: new GenerationOptions { MemberMonthlyDollars = 0, TotalMonthlyDollars = 0 });
        await harness.Keys.SetAsync(Author, provider, Secret, None);
        var id = await Start(harness, provider);

        await Advance(harness, id);

        Assert.Equal([(provider, Secret)], mine.Asked);
        Assert.Equal(model, Assert.Single(mine.Model.Requests).Model);
        Assert.Empty(owner.Requests);
        var attempt = Assert.Single(await harness.Store.AttemptsAsync(id, None));
        Assert.Equal((0L, (long?)0L), (attempt.Hold, attempt.Cost));
    }

    [Fact]
    public async Task A_key_the_provider_rejects_fails_the_run()
    {
        var owner = new FakeModel();
        var mine = new FakeMemberModels();
        mine.Model.Answers.Enqueue(new ModelOutcome.Rejected(401));
        await using var harness = await Harness.StartAsync(model: owner, memberModels: mine);
        await harness.Keys.SetAsync(Author, "anthropic", Secret, None);
        var id = await Start(harness, "anthropic");

        var view = await Advance(harness, id);

        Assert.Equal("key_rejected", (string?)view.Body["reason"]);
        Assert.Empty(owner.Requests);
    }

    [Fact]
    public async Task Deleting_the_key_during_a_run_stops_it_and_publishes_nothing()
    {
        var owner = new FakeModel();
        var mine = new FakeMemberModels();
        await using var harness = await Harness.StartAsync(model: owner, memberModels: mine);
        await harness.Keys.SetAsync(Author, "anthropic", Secret, None);
        var id = await Start(harness, "anthropic");
        // The request is already out when the key goes, and its answer is a usable pack.
        mine.Model.Answers.Enqueue(FakeModel.Says("""{"pack":{"kindId":"story-graph","campaigns":[],"strings":{}}}"""));
        mine.Model.During = () => harness.Keys.DeleteAsync(Author, "anthropic", None);

        await Advance(harness, id);
        var view = await Advance(harness, id);

        Assert.Equal(("cancelled", "key_deleted"), ((string?)view.Body["state"], (string?)view.Body["reason"]));
        Assert.Single(mine.Model.Requests);
        Assert.Empty(owner.Requests);
        Assert.Empty(harness.Game.Published);
        Assert.DoesNotContain(harness.Game.Calls, call => call.Path == "/authoring/check");
    }

    [Fact]
    public async Task Replacing_the_key_fails_the_runs_on_the_old_one()
    {
        var mine = new FakeMemberModels();
        await using var harness = await Harness.StartAsync(memberModels: mine);
        await harness.Keys.SetAsync(Author, "openai", Secret, None);
        var id = await Start(harness, "openai");

        await harness.Keys.SetAsync(Author, "openai", Secret + "-new", None);
        var view = await Advance(harness, id);

        Assert.Equal(("failed", "key_replaced"), ((string?)view.Body["state"], (string?)view.Body["reason"]));
        Assert.Empty(mine.Model.Requests);
    }

    [Fact]
    public async Task A_run_cannot_start_on_a_key_that_is_not_stored()
    {
        await using var harness = await Harness.StartAsync(model: new FakeModel());

        var reply = await harness.Runs.StartAsync(Author, new RunRequest("A lighthouse.", "story-graph", null, "anthropic"), None);

        Assert.Equal("no_key", (string?)reply.Body["code"]);
    }

    private static async Task<string> Start(Harness harness, string provider)
    {
        var started = await harness.Runs.StartAsync(Author, new RunRequest("A lighthouse.", "story-graph", null, provider), None);
        Assert.Equal(201, started.Status);
        return (string)started.Body["runId"]!;
    }

    private static async Task<Reply> Advance(Harness harness, string id)
    {
        var run = await harness.Store.FindRunAsync(Author, id, None);
        await harness.Runs.AdvanceAsync(run!, None);
        return await harness.Runs.ViewAsync(Author, id, None);
    }

    private sealed class FakeMemberModels : IMemberModelProviders
    {
        public FakeModel Model { get; } = new();

        public List<(string Provider, string Key)> Asked { get; } = [];

        public IModelProvider For(string provider, string apiKey)
        {
            Asked.Add((provider, apiKey));
            return Model;
        }
    }
}
