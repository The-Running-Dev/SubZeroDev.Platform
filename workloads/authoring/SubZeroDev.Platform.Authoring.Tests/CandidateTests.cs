using System.Text.Json.Nodes;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>AI authoring S5: minted ids, candidates, their quotas and publication records.</summary>
public sealed class CandidateTests
{
    private static readonly Member Author = new("tenant-1", "https://issuer.test", "author-1");
    private static readonly CancellationToken None = CancellationToken.None;

    private static string? Code(Reply reply) => reply.Body["code"]?.GetValue<string>();

    [Fact]
    public async Task A_new_pack_gets_a_minted_id_and_first_version_and_publishes_the_stored_bytes()
    {
        await using var harness = await Harness.StartAsync();
        var candidate = await harness.CandidateAsync(Author);

        var published = await harness.Candidates.PublishAsync(Author, candidate, None);

        Assert.Equal(201, published.Status);
        var sent = (JsonObject)JsonNode.Parse(Assert.Single(harness.Game.Published))!;
        Assert.Matches("^ai-[0-9a-f]{32}$", sent["pack"]!["id"]!.GetValue<string>());
        Assert.Equal("1.0.0", sent["pack"]!["version"]!.GetValue<string>());
        Assert.False(sent.ContainsKey("expect"));
    }

    [Fact]
    public async Task A_campaign_id_not_minted_for_the_member_is_refused_without_asking_game_service()
    {
        await using var harness = await Harness.StartAsync();
        var theirs = (await harness.Candidates.MintAsync(Author with { Subject = "author-2" }, 1, None))[0];

        foreach (var id in new[] { theirs, "ai-" + new string('0', 32), "world-graph-mvp" })
        {
            var reply = await harness.Candidates.CheckAsync(Author, Harness.Pack(id), null, None);

            Assert.False(reply.Body["passed"]!.GetValue<bool>());
            Assert.Equal("id_not_minted", reply.Body["findings"]![0]!["code"]!.GetValue<string>());
            Assert.False(reply.Body.ContainsKey("candidateId"));
        }

        Assert.Empty(harness.Game.Calls);
    }

    [Theory]
    [InlineData("tenant-1", "author-2")]
    [InlineData("tenant-2", "author-1")]
    public async Task A3_another_members_or_tenants_candidate_answers_as_one_that_does_not_exist(string tenant, string subject)
    {
        await using var harness = await Harness.StartAsync();
        var unpublished = await harness.CandidateAsync(Author);
        var published = await harness.CandidateAsync(Author, "published");
        await harness.Candidates.PublishAsync(Author, published, None);
        var other = Author with { Tenant = tenant, Subject = subject };
        var calls = harness.Game.Calls.Count;

        var never = "ai-" + new string('f', 32);
        foreach (var id in new[] { unpublished, published })
        {
            Assert.Equal(
                (await harness.Candidates.PublishAsync(other, never, None)).Body.ToJsonString(),
                (await harness.Candidates.PublishAsync(other, id, None)).Body.ToJsonString());
            var state = await harness.Candidates.StateAsync(other, id, None);
            Assert.Equal((404, "unknown_candidate"), (state.Status, Code(state)));
        }

        Assert.Equal(calls, harness.Game.Calls.Count);
    }

    [Fact]
    public async Task A11_after_expiry_a_published_candidate_answers_its_result_and_another_has_expired()
    {
        await using var harness = await Harness.StartAsync();
        var published = await harness.CandidateAsync(Author);
        var never = await harness.CandidateAsync(Author, "never");
        var first = await harness.Candidates.PublishAsync(Author, published, None);

        harness.Clock.Advance(harness.Limits.Lifetime + TimeSpan.FromSeconds(1));
        await harness.Store.SweepAsync(harness.Clock.UtcNow.ToUnixTimeSeconds(), None);

        var again = await harness.Candidates.PublishAsync(Author, published, None);
        Assert.Equal(first.Body.ToJsonString(), again.Body.ToJsonString());
        var expired = await harness.Candidates.PublishAsync(Author, never, None);
        Assert.Equal((410, "candidate_expired"), (expired.Status, Code(expired)));
        Assert.Single(harness.Game.Published);
    }

    [Fact]
    public async Task A10_after_a_lost_reply_the_same_bytes_are_sent_again_even_past_expiry()
    {
        await using var harness = await Harness.StartAsync();
        var candidate = await harness.CandidateAsync(Author);
        harness.Game.Publishes.Enqueue(null);

        Assert.Equal("outcome_unknown", Code(await harness.Candidates.PublishAsync(Author, candidate, None)));
        harness.Clock.Advance(harness.Limits.Lifetime + TimeSpan.FromSeconds(1));
        await harness.Store.SweepAsync(harness.Clock.UtcNow.ToUnixTimeSeconds(), None);
        var again = await harness.Candidates.PublishAsync(Author, candidate, None);

        Assert.Equal(201, again.Status);
        var sent = harness.Game.Published.ToList();
        Assert.Equal(2, sent.Count);
        Assert.Equal(sent[0], sent[1]);
    }

    [Fact]
    public async Task A_refusal_is_recorded_and_busy_leaves_nothing_behind()
    {
        await using var harness = await Harness.StartAsync();
        var refused = await harness.CandidateAsync(Author);
        harness.Game.Publishes.Enqueue(FakeGame.Answer(409, """{"code":"state_changed"}"""));
        Assert.Equal("state_changed", Code(await harness.Candidates.PublishAsync(Author, refused, None)));

        var busy = await harness.CandidateAsync(Author, "busy");
        harness.Game.Publishes.Enqueue(FakeGame.Answer(503, """{"code":"check_busy"}"""));
        Assert.Equal("check_busy", Code(await harness.Candidates.PublishAsync(Author, busy, None)));

        harness.Clock.Advance(harness.Limits.Lifetime + TimeSpan.FromSeconds(1));
        Assert.Equal("state_changed", Code(await harness.Candidates.PublishAsync(Author, refused, None)));
        Assert.Equal("candidate_expired", Code(await harness.Candidates.PublishAsync(Author, busy, None)));
    }

    [Fact]
    public async Task At_the_members_limit_the_oldest_goes_but_never_one_with_a_publish_unresolved()
    {
        await using var harness = await Harness.StartAsync(new CandidateOptions { PerMember = 2 });
        var unresolved = await harness.CandidateAsync(Author, "1");
        harness.Game.Publishes.Enqueue(null);
        await harness.Candidates.PublishAsync(Author, unresolved, None);
        harness.Clock.Advance(TimeSpan.FromSeconds(1));
        var oldest = await harness.CandidateAsync(Author, "2");
        harness.Clock.Advance(TimeSpan.FromSeconds(1));
        var newest = await harness.CandidateAsync(Author, "3");

        Assert.Equal("unknown_candidate", Code(await harness.Candidates.PublishAsync(Author, oldest, None)));
        Assert.Equal(201, (await harness.Candidates.PublishAsync(Author, unresolved, None)).Status);
        Assert.Equal(201, (await harness.Candidates.PublishAsync(Author, newest, None)).Status);
    }

    [Fact]
    public async Task A_full_store_refuses_a_check_and_removes_nothing()
    {
        await using var harness = await Harness.StartAsync(new CandidateOptions { TotalBytes = 300 });
        var first = await harness.CandidateAsync(Author);
        var campaign = (await harness.Candidates.MintAsync(Author, 1, None))[0];

        var reply = await harness.Candidates.CheckAsync(Author, Harness.Pack(campaign, new string('x', 100)), null, None);

        Assert.Equal((429, "candidate_store_full"), (reply.Status, Code(reply)));
        Assert.Equal(201, (await harness.Candidates.PublishAsync(Author, first, None)).Status);
    }

    [Fact]
    public async Task A_revision_keeps_the_packs_ids_takes_the_next_version_and_sends_what_was_shown()
    {
        await using var harness = await Harness.StartAsync();
        harness.Game.Read = FakeGame.Answer(
            200,
            """{"latestVersion":"1.0.1","versions":["1.0.0","1.0.1"],"pack":{"campaigns":[{"id":"uploaded-campaign"}]}}""");
        var shown = new Expectation(4, "audience-token", "1.0.0");

        var checkedReply = await harness.Candidates.CheckAsync(
            Author, Harness.Pack("uploaded-campaign"), new Revises("uploaded-pack", shown), None);
        await harness.Candidates.PublishAsync(Author, checkedReply.Body["candidateId"]!.GetValue<string>(), None);

        var sent = JsonNode.Parse(Assert.Single(harness.Game.Published))!;
        Assert.Equal("uploaded-pack", sent["pack"]!["id"]!.GetValue<string>());
        Assert.Equal("1.0.2", sent["pack"]!["version"]!.GetValue<string>());
        Assert.Equal(
            """{"revision":4,"audience":"audience-token","pinnedVersion":"1.0.0"}""", sent["expect"]!.ToJsonString());
    }

    [Theory]
    [InlineData("1.0.0", "1.0.1")]
    [InlineData("2", "3")]
    [InlineData("1.0-beta", "1.0-beta.1")]
    public void The_next_version_is_past_every_version_held(string latest, string next) =>
        Assert.Equal(next, CandidateService.NextVersion(latest, [latest]));
}
