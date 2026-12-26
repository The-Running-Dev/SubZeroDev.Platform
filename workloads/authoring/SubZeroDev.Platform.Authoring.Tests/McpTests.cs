using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using SubZeroDev.Platform.Persistence;

namespace SubZeroDev.Platform.Authoring.Tests;

/// <summary>The whole service over HTTP, as a member's AI client reaches it.</summary>
public sealed class McpTests
{
    private const string Issuer = "https://id.test/realms/members";
    private const string Audience = "https://authoring.test/";

    [Fact]
    public async Task A_deploy_reads_the_revision_before_anyone_signs_in()
    {
        var revision = new string('a', 40);
        await using var server = await Server.StartDeployedAsync(revision);
        await using var unlabelled = await Server.StartAsync();

        var answer = await server.Http.GetAsync("/health/deployed", CancellationToken.None);

        Assert.Equal($$"""{"revision":"{{revision}}","status":"Healthy"}""", await answer.Content.ReadAsStringAsync());
        Assert.Equal(503, (int)(await unlabelled.Http.GetAsync("/health/deployed", CancellationToken.None)).StatusCode);
    }

    [Fact]
    public async Task The_client_is_offered_the_authoring_tools_and_nothing_that_changes_who_sees_a_pack()
    {
        await using var server = await Server.StartAsync();
        await using var client = await server.ConnectAsync("member-1");

        var tools = await client.ListToolsAsync();

        Assert.Equal(
            [
                "authoring_check", "authoring_format", "authoring_list_packs", "authoring_new_ids", "authoring_play",
                "authoring_publication_state", "authoring_publish", "authoring_read_pack",
            ],
            tools.Select(tool => tool.Name).Order());
    }

    [Fact]
    public async Task A_member_checks_publishes_and_plays_as_the_token_names_them()
    {
        await using var server = await Server.StartAsync();
        await using var client = await server.ConnectAsync("member-1");

        var ids = await Call(client, "authoring_new_ids", new() { ["count"] = 1 });
        var checkedPack = await Call(client, "authoring_check", new()
        {
            ["pack"] = Harness.Pack(ids["ids"]![0]!.GetValue<string>()),
        });
        var published = await Call(client, "authoring_publish", new()
        {
            ["candidateId"] = checkedPack["candidateId"]!.GetValue<string>(),
        });
        await Call(client, "authoring_play", new()
        {
            ["operation"] = "create-session",
            ["request"] = new JsonObject { ["campaignId"] = ids["ids"]![0]!.GetValue<string>() },
        });

        Assert.Equal(7, published["publishSeq"]!.GetValue<int>());
        Assert.All(server.Game.Calls, call => Assert.Equal(new Member("implicit-tenant", Issuer, "member-1"), call.Member));
        Assert.Equal(["/authoring/check", "/authoring/publish", "/v1/create-session"], server.Game.Calls.Select(call => call.Path));
    }

    [Theory]
    [InlineData("delete-save")]
    [InlineData("../account/packs")]
    public async Task Play_sends_nothing_for_another_operation(string operation)
    {
        await using var server = await Server.StartAsync();
        await using var client = await server.ConnectAsync("member-1");

        var result = await client.CallToolAsync("authoring_play", new Dictionary<string, object?>
        {
            ["operation"] = operation,
            ["request"] = new JsonObject(),
        });

        Assert.True(result.IsError);
        Assert.Empty(server.Game.Calls);
    }

    [Fact]
    public async Task Another_members_candidate_is_unknown()
    {
        await using var server = await Server.StartAsync();
        await using var first = await server.ConnectAsync("member-1");
        await using var second = await server.ConnectAsync("member-2");
        var ids = await Call(first, "authoring_new_ids", new() { ["count"] = 1 });
        var checkedPack = await Call(first, "authoring_check", new()
        {
            ["pack"] = Harness.Pack(ids["ids"]![0]!.GetValue<string>()),
        });

        var result = await second.CallToolAsync("authoring_publish", new Dictionary<string, object?>
        {
            ["candidateId"] = checkedPack["candidateId"]!.GetValue<string>(),
        });

        Assert.True(result.IsError);
        Assert.Contains("unknown_candidate", Text(result));
        Assert.Empty(server.Game.Published);
    }

    [Fact]
    public async Task Each_member_has_an_hourly_limit_on_checks_and_publishes()
    {
        await using var server = await Server.StartAsync(("Checks", "2"), ("Publishes", "1"));
        await using var client = await server.ConnectAsync("member-1");
        var candidates = new List<string>();
        var ids = await Call(client, "authoring_new_ids", new() { ["count"] = 1 });
        var pack = Harness.Pack(ids["ids"]![0]!.GetValue<string>());
        for (var i = 0; i < 2; i++)
        {
            candidates.Add((await Call(client, "authoring_check", new() { ["pack"] = pack }))["candidateId"]!.GetValue<string>());
        }

        var third = await client.CallToolAsync("authoring_check", new Dictionary<string, object?> { ["pack"] = pack });
        await Call(client, "authoring_publish", new() { ["candidateId"] = candidates[0] });
        var again = await Call(client, "authoring_publish", new() { ["candidateId"] = candidates[0] });
        var over = await client.CallToolAsync("authoring_publish", new Dictionary<string, object?> { ["candidateId"] = candidates[1] });

        Assert.Contains("hourly_limit", Text(third));
        Assert.Equal(7, again["publishSeq"]!.GetValue<int>());
        Assert.Contains("hourly_limit", Text(over));
        Assert.Single(server.Game.Published);
    }

    [Theory]
    [InlineData(null, null)]
    [InlineData("https://game.test/", "member-1")]
    public async Task Without_a_token_for_this_server_the_client_is_told_where_to_sign_in(string? audience, string? subject)
    {
        await using var server = await Server.StartAsync();
        using var request = new HttpRequestMessage(HttpMethod.Post, "/mcp")
        {
            Content = new StringContent("{}", System.Text.Encoding.UTF8, "application/json"),
        };
        if (audience is not null)
        {
            request.Headers.Authorization = new("Bearer", server.Token(subject!, audience));
        }

        using var response = await server.Http.SendAsync(request);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(
            "Bearer resource_metadata=\"https://authoring.test/.well-known/oauth-protected-resource/mcp\"",
            response.Headers.WwwAuthenticate.ToString());
        var metadata = JsonNode.Parse(await server.Http.GetStringAsync("/.well-known/oauth-protected-resource/mcp"))!;
        Assert.Equal("https://authoring.test/mcp", metadata["resource"]!.GetValue<string>());
        Assert.Equal(Issuer, metadata["authorization_servers"]![0]!.GetValue<string>());
    }

    private static async Task<JsonNode> Call(McpClient client, string tool, Dictionary<string, object?> arguments)
    {
        var result = await client.CallToolAsync(tool, arguments);
        Assert.False(result.IsError ?? false, Text(result));
        return JsonNode.Parse(Text(result))!;
    }

    private static string Text(CallToolResult result) => string.Concat(result.Content.OfType<TextContentBlock>().Select(block => block.Text));

    internal sealed class Server(WebApplication app, FakeGame game, ECDsa key, HttpClient http, string directory) : IAsyncDisposable
    {
        public FakeGame Game => game;

        public HttpClient Http => http;

        public const string WebAudience = "https://authoring.test/web";

        public static Task<Server> StartDeployedAsync(string revision) =>
            StartAsync(new Dictionary<string, string?> { ["Authoring:Revision"] = revision });

        public static Task<Server> StartAsync(params (string Name, string Value)[] limits) =>
            StartAsync(limits.ToDictionary(limit => $"Authoring:HourlyLimits:{limit.Name}", limit => (string?)limit.Value));

        /// <summary>The service with the web page's sign-in configured.</summary>
        public static Task<Server> StartWebAsync() => StartAsync(new Dictionary<string, string?>
        {
            ["Platform:Identity:Bearer:Assistant:Audiences:1"] = WebAudience,
            ["Authoring:Web:Audience"] = WebAudience,
            ["SubZeroDev:SignIn:Web:Issuer"] = Issuer,
            ["SubZeroDev:SignIn:Web:ClientId"] = "authoring-web",
            ["SubZeroDev:SignIn:Web:RedirectPath"] = "/signin-callback",
        });

        private static async Task<Server> StartAsync(Dictionary<string, string?> extra)
        {
            var directory = Directory.CreateTempSubdirectory("authoring-mcp-").FullName;
            var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var keyPath = Path.Combine(directory, "game.pem");
            File.WriteAllText(keyPath, key.ExportPkcs8PrivateKeyPem());
            var parameters = key.ExportParameters(false);
            var jwks = JsonSerializer.Serialize(new
            {
                keys = new[]
                {
                    new
                    {
                        kty = "EC", crv = "P-256", kid = "test", use = "sig", alg = "ES256",
                        x = Base64UrlEncoder.Encode(parameters.Q.X), y = Base64UrlEncoder.Encode(parameters.Q.Y),
                    },
                },
            });
            var settings = new Dictionary<string, string?>
            {
                ["Platform:CompositionProfile"] = "Operated",
                ["Platform:Persistence:Provider"] = "Sqlite",
                ["Platform:Persistence:ConnectionString"] = $"Data Source={Path.Combine(directory, "authoring.db")}",
                ["Platform:Outbox:ProcessedRetention"] = "1.00:00:00",
                ["Platform:Outbox:PoisonedRetention"] = "30.00:00:00",
                ["Platform:Identity:Bearer:Assistant:Issuer"] = Issuer,
                ["Platform:Identity:Bearer:Assistant:Audiences:0"] = Audience,
                ["Platform:Identity:Bearer:Assistant:Algorithms:0"] = "ES256",
                ["Platform:Identity:Bearer:Assistant:SigningKeys"] = jwks,
                ["Authoring:Mcp:PublicUrl"] = Audience,
                ["Authoring:GameService:BaseAddress"] = "http://game.test/",
                ["Authoring:GameService:Issuer"] = "authoring",
                ["Authoring:GameService:Audience"] = "game",
                ["Authoring:GameService:KeyId"] = "test",
                ["Authoring:GameService:SigningKeyPath"] = keyPath,
            };
            foreach (var (name, value) in extra)
            {
                settings[name] = value;
            }

            var game = new FakeGame { Read = FakeGame.Answer(200, "{}") };
            var builder = WebApplication.CreateBuilder(new WebApplicationOptions { ContentRootPath = directory });
            builder.Configuration.AddInMemoryCollection(settings);
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Services.AddSingleton<IGameService>(game);
            builder.Services.AddAuthoringModules();
            builder.AddAuthoring();
            var app = builder.Build();
            app.MapAuthoring();
            var applied = await app.Services.GetRequiredService<IMigrationRunner>().ApplyAsync(CancellationToken.None);
            Assert.True(applied.IsSuccess);
            await app.StartAsync();
            var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
            return new Server(app, game, key, new HttpClient { BaseAddress = new Uri(address) }, directory);
        }

        public string Token(string subject, string audience = Audience) => new JwtSecurityTokenHandler().WriteToken(new JwtSecurityToken(
            Issuer,
            audience,
            [new Claim("sub", subject)],
            DateTime.UtcNow.AddMinutes(-1),
            DateTime.UtcNow.AddMinutes(5),
            new SigningCredentials(new ECDsaSecurityKey(key) { KeyId = "test" }, SecurityAlgorithms.EcdsaSha256)));

        public Task<McpClient> ConnectAsync(string subject) => McpClient.CreateAsync(new HttpClientTransport(
            new HttpClientTransportOptions
            {
                Endpoint = new Uri(http.BaseAddress!, "/mcp"),
                TransportMode = HttpTransportMode.StreamableHttp,
                AdditionalHeaders = new Dictionary<string, string> { ["Authorization"] = "Bearer " + Token(subject) },
            }));

        public async ValueTask DisposeAsync()
        {
            http.Dispose();
            await app.DisposeAsync();
            SqliteConnection.ClearAllPools();
            Directory.Delete(directory, recursive: true);
            key.Dispose();
        }
    }
}
