using Testcontainers.PostgreSql;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>The store's SQL against the database a deployment uses.
/// <c>AUTHORING_TEST_POSTGRES</c> names a server to use instead of starting a container.</summary>
public sealed class PostgresTests
{
    private static readonly Member Author = new("tenant-1", "https://issuer.test", "author-1");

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

        Assert.Equal(404, gone.Status);
        Assert.Equal(first.Body.ToJsonString(), again.Body.ToJsonString());
    }
}
