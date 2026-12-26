using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Persistence;
using SubZeroDev.Platform.Testing;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>game-service as these tests need it: it records every call and answers from a queue or a
/// default.</summary>
internal sealed class FakeGame : IGameService
{
    public List<(Member Member, string Path, string Body)> Calls { get; } = [];

    /// <summary>Answers for publish, in order; null is a reply that never arrived.</summary>
    public Queue<GameAnswer?> Publishes { get; } = new();

    public GameAnswer? Read { get; set; }

    /// <summary>Answers for check, in order; a passing one once the queue is empty.</summary>
    public Queue<GameAnswer> Checks { get; } = new();

    /// <summary>What happens while a call to a path is out.</summary>
    public Dictionary<string, Func<Task>> During { get; } = [];

    public async Task<GameAnswer?> PostAsync(Member member, string path, string body, CancellationToken cancellationToken)
    {
        Calls.Add((member, path, body));
        if (During.Remove(path, out var during))
        {
            await during();
        }

        return (path switch
        {
            "/authoring/check" => Checks.Count > 0 ? Checks.Dequeue() : Answer(200, """{"passed":true,"findings":[]}"""),
            "/authoring/format" => Answer(200, """{"kindId":"story-graph","notes":[]}"""),
            "/authoring/publish" => Publishes.Count > 0 ? Publishes.Dequeue() : Receipt,
            "/authoring/publication" => Answer(200, """{"state":"live"}"""),
            _ => Read,
        });
    }

    public static GameAnswer Receipt => Answer(201, """{"publishSeq":7,"replayed":false}""");

    public static GameAnswer Answer(int status, string json) => new(status, (JsonObject)JsonNode.Parse(json)!);

    public IEnumerable<string> Published => Calls.Where(call => call.Path == "/authoring/publish").Select(call => call.Body);
}

/// <summary>The service over a migrated database.</summary>
internal sealed class Harness : IAsyncDisposable
{
    private readonly IPlatformTestHost host;
    private readonly string? file;

    private Harness(IPlatformTestHost host, FakeGame game, CandidateOptions limits, string? file)
    {
        this.host = host;
        this.file = file;
        Game = game;
        Limits = limits;
    }

    public FakeGame Game { get; }

    public CandidateOptions Limits { get; }

    public CandidateService Candidates => host.Services.GetRequiredService<CandidateService>();

    public AuthoringStore Store => host.Services.GetRequiredService<AuthoringStore>();

    public FakeClock Clock => host.Clock;

    public RunService Runs => host.Services.GetRequiredService<RunService>();

    public KeyService Keys => host.Services.GetRequiredService<KeyService>();

    /// <param name="postgres">A PostgreSQL connection string; SQLite when null.</param>
    public static async Task<Harness> StartAsync(
        CandidateOptions? limits = null, string? postgres = null, IModelProvider? model = null, GenerationOptions? generation = null,
        IMemberModelProviders? memberModels = null)
    {
        var game = new FakeGame();
        var chosen = limits ?? new CandidateOptions();
        var file = postgres is null ? Path.Combine(Path.GetTempPath(), $"authoring-{Guid.NewGuid():N}.db") : null;
        var host = await PlatformTestHost.CreateBuilder()
            .WithProvider(postgres is null ? PersistenceProvider.Sqlite : PersistenceProvider.PostgreSql)
            .WithSetting("Persistence:ConnectionString", postgres ?? $"Data Source={file}")
            .WithServices(services =>
            {
                services.AddSingleton<IGameService>(game);
                services.AddSingleton(chosen);
                services.AddSingleton(generation ?? new GenerationOptions());
                services.AddSingleton(new KeyVault(new byte[32]));
                if (memberModels is not null)
                {
                    services.AddSingleton(memberModels);
                }

                if (model is not null)
                {
                    services.AddSingleton(model);
                }

                new AuthoringModule().Register(services);
            })
            .StartAsync(CancellationToken.None);
        var applied = await host.Services.GetRequiredService<IMigrationRunner>().ApplyAsync(CancellationToken.None);
        Assert.True(applied.IsSuccess);
        return new Harness(host, game, chosen, file);
    }

    public static JsonObject Pack(string campaignId, string note = "") => new()
    {
        ["kindId"] = "story-graph",
        ["campaigns"] = new JsonArray(new JsonObject { ["id"] = campaignId }),
        ["strings"] = new JsonObject { ["note"] = note },
    };

    /// <summary>A candidate for a new pack, its campaign id minted for the member.</summary>
    public async Task<string> CandidateAsync(Member member, string note = "")
    {
        var campaign = (await Candidates.MintAsync(member, 1, CancellationToken.None))[0];
        var reply = await Candidates.CheckAsync(member, Pack(campaign, note), null, CancellationToken.None);
        Assert.Equal(200, reply.Status);
        return reply.Body["candidateId"]!.GetValue<string>();
    }

    public async ValueTask DisposeAsync()
    {
        await host.DisposeAsync();
        if (file is not null)
        {
            SqliteConnection.ClearAllPools();
            File.Delete(file);
        }
    }
}
