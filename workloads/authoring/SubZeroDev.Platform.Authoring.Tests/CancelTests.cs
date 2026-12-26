namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>Stopping a run and deleting authoring data while a worker is on it (AI authoring S10;
/// scenario A15).</summary>
public sealed class CancelTests
{
    private static readonly Member Author = new("implicit-tenant", "https://issuer.test", "author-1");

    private static readonly CancellationToken None = CancellationToken.None;

    [Fact]
    public async Task A_run_cancelled_while_the_model_writes_publishes_nothing_and_its_money_still_counts()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness);
        model.Answers.Enqueue(Written);
        model.During = () => harness.Runs.CancelAsync(Author, id, None);

        await Advance(harness, id);

        var view = await harness.Runs.ViewAsync(Author, id, None);
        Assert.Equal("cancelled", (string?)view.Body["state"]);
        var attempt = Assert.Single(await harness.Store.AttemptsAsync(id, None));
        Assert.Equal(("settled", (long?)((1000 * 2) + (500 * 10))), (attempt.State, attempt.Cost));
        Assert.DoesNotContain(harness.Game.Calls, call => call.Path is "/authoring/check" or "/authoring/publish");
    }

    [Theory]
    [InlineData("model")]
    [InlineData("/authoring/check")]
    public async Task Data_deleted_under_a_worker_is_not_recreated_and_nothing_is_published(string during)
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness);
        model.Answers.Enqueue(Written);
        Func<Task> delete = () => harness.Store.DeleteDataAsync(Author, None);
        if (during == "model")
        {
            model.During = delete;
        }
        else
        {
            harness.Game.During[during] = delete;
        }

        await Advance(harness, id);

        Assert.Equal(404, (await harness.Runs.ViewAsync(Author, id, None)).Status);
        Assert.Empty(harness.Game.Published);
        Assert.Null(await harness.Store.LatestRunAsync(Author, None));
        // What was spent stays, so deleting cannot reset a cap.
        Assert.Equal("settled", Assert.Single(await harness.Store.AttemptsAsync(id, None)).State);
    }

    [Fact]
    public async Task Publishing_that_has_started_is_too_late_to_cancel()
    {
        var model = new FakeModel();
        await using var harness = await Harness.StartAsync(model: model);
        var id = await Start(harness);
        model.Answers.Enqueue(Written);
        Reply? late = null;
        harness.Game.During["/authoring/publish"] = async () => late = await harness.Runs.CancelAsync(Author, id, None);

        await Advance(harness, id);

        Assert.Equal((409, "too_late", "publishing"), (late!.Status, (string?)late.Body["code"], (string?)late.Body["state"]));
        Assert.Equal("published", (string?)(await harness.Runs.ViewAsync(Author, id, None)).Body["state"]);
    }

    [Fact]
    public async Task Only_one_worker_holds_a_run_and_the_one_it_is_taken_from_writes_nothing()
    {
        await using var harness = await Harness.StartAsync(model: new FakeModel());
        var id = await Start(harness);
        var store = harness.Store;
        var now = harness.Clock.UtcNow.ToUnixTimeSeconds();

        var first = await store.ClaimAsync(id, now, now + 60, None);
        var second = await store.ClaimAsync(id, now, now + 60, None);
        using (store.Fenced(id, first!.Value.Token))
        {
            await store.ReserveAsync(Author, id, 100, 3, null, 1_000_000, None);
            await store.MarkSentAsync(id, 1, None);
        }

        var taken = await store.ClaimAsync(id, now + 61, now + 121, None);

        Assert.Null(second);
        Assert.Equal(first.Value.Token + 1, taken!.Value.Token);
        // Sent by a worker that stopped renewing: it counts its whole hold, and is not sent again.
        Assert.Equal((1L, "settled", 100L, (long?)100), Assert.Single(await store.AttemptsAsync(id, None)));
        using (store.Fenced(id, first.Value.Token))
        {
            await Assert.ThrowsAnyAsync<RunEndedException>(() => store.ReserveAsync(Author, id, 100, 3, null, 1_000_000, None));
        }
    }

    [Fact]
    public async Task A_spent_month_keeps_the_amount_and_drops_the_identity_of_deleted_data()
    {
        await using var harness = await Harness.StartAsync(model: new FakeModel());
        var id = await Start(harness);
        await harness.Store.ReserveAsync(Author, id, 100, 3, null, 1_000_000, None);
        await harness.Store.MarkSentAsync(id, 1, None);
        await harness.Store.DeleteDataAsync(Author, None);

        await harness.Store.ForgetSpendersAsync("9999-01", None);

        Assert.Single(await harness.Store.AttemptsAsync(id, None));
    }

    private static ModelOutcome Written =>
        FakeModel.Says("""{"pack":{"kindId":"story-graph","campaigns":[],"strings":{}}}""");

    private static async Task<string> Start(Harness harness)
    {
        var started = await harness.Runs.StartAsync(Author, new RunRequest("A lighthouse.", "story-graph", null), None);
        Assert.Equal(201, started.Status);
        return (string)started.Body["runId"]!;
    }

    private static async Task Advance(Harness harness, string id)
    {
        var run = await harness.Store.FindRunAsync(Author, id, None);
        await harness.Runs.AdvanceAsync(run!, None);
    }
}
