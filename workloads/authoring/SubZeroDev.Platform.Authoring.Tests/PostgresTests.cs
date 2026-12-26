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
}
