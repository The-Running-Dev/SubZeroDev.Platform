using Testcontainers.PostgreSql;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>The store's SQL against the database a deployment uses.
/// <c>AUTHORING_TEST_POSTGRES</c> names a server to use instead of starting a container.</summary>
public sealed class PostgresTests
{
    // New each run: a named server keeps its rows, and the hourly limit counts them.
    private static readonly Member Author = new("tenant-1", "https://issuer.test", Guid.NewGuid().ToString("N"));

    [Fact]
    public async Task Checks_publishes_replays_and_sweeps()
    {
        var connection = Environment.GetEnvironmentVariable("AUTHORING_TEST_POSTGRES");
        await using var container = connection is null ? new PostgreSqlBuilder("postgres:16-alpine").Build() : null;
        if (container is not null)
        {
            await container.StartAsync();
            connection = container.GetConnectionString();
        }

        await using var harness = await Harness.StartAsync(new CandidateOptions { PerMember = 1 }, connection);
        var replaced = await harness.CandidateAsync(Author, "1");
        harness.Clock.Advance(TimeSpan.FromSeconds(1));
        var candidate = await harness.CandidateAsync(Author, "2");

        var gone = await harness.Candidates.PublishAsync(Author, replaced, CancellationToken.None);
        var first = await harness.Candidates.PublishAsync(Author, candidate, CancellationToken.None);
        harness.Clock.Advance(harness.Limits.Lifetime + TimeSpan.FromSeconds(1));
        await harness.Store.SweepAsync(harness.Clock.UtcNow.ToUnixTimeSeconds(), CancellationToken.None);
        var again = await harness.Candidates.PublishAsync(Author, candidate, CancellationToken.None);

        var counted = await harness.Store.TryUseAsync(Author, "ids", 1, 7200, CancellationToken.None);
        var over = await harness.Store.TryUseAsync(Author, "ids", 1, 7201, CancellationToken.None);
        var later = await harness.Store.TryUseAsync(Author, "ids", 1, 10800, CancellationToken.None);

        Assert.Equal((true, false, true), (counted, over, later));
        Assert.Equal(404, gone.Status);
        Assert.Equal(first.Body.ToJsonString(), again.Body.ToJsonString());
    }

    /// <summary>Scenario A7: the database the deployment uses serializes reservations.</summary>
    [Fact]
    public async Task Concurrent_reservations_never_pass_a_cap()
    {
        var connection = Environment.GetEnvironmentVariable("AUTHORING_TEST_POSTGRES");
        await using var container = connection is null ? new PostgreSqlBuilder("postgres:16-alpine").Build() : null;
        if (container is not null)
        {
            await container.StartAsync();
            connection = container.GetConnectionString();
        }

        await using var harness = await Harness.StartAsync(postgres: connection);
        // New each run: a named server keeps its rows. The total cap is out of reach for that reason.
        var member = Author with { Subject = Guid.NewGuid().ToString("N") };

        await Task.WhenAll(Enumerable.Range(0, 20).Select(_ => harness.Store.AttemptsAsync("warm", CancellationToken.None)));
        var reservations = await Task.WhenAll(Enumerable.Range(0, 40).Select(_ => harness.Store.ReserveAsync(
            member, Guid.NewGuid().ToString("N"), 100, 3, 500, long.MaxValue, CancellationToken.None)));

        Assert.Equal(5, reservations.Count(reservation => reservation.Number is not null));
        Assert.All(reservations.Where(r => r.Number is null), r => Assert.Equal("member_cap", r.Refusal));
    }
}
