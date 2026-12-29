using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;

namespace SubZeroDev.Platform.Mcp.Bridge.Tests;

/// <summary>A Platform web host with the MCP module, and a real streamable-HTTP client for it.</summary>
internal sealed class Harness(WebApplication app, Harness.Sink audit, Uri address) : IAsyncDisposable
{
    internal static readonly PermissionName Read = new("Sample.Notes.Read");
    internal static readonly PermissionName Write = new("Sample.Notes.Write");
    private const string PrincipalHeader = "X-Test-Principal";

    internal Sink Audit { get; } = audit;

    internal static async Task<Harness> StartAsync(
        IReadOnlyCollection<string> exposed,
        Action<IServiceCollection> register,
        IReadOnlyCollection<PermissionName>? grants = null,
        AuthorizationError? providerError = null)
    {
        var audit = new Sink();
        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions { EnvironmentName = "Production" });
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Platform:CompositionProfile"] = "Operated",
            ["Platform:Persistence:Provider"] = "Sqlite",
            ["Platform:Persistence:ConnectionString"] = "Data Source=:memory:",
            ["Platform:Outbox:ProcessedRetention"] = "1.00:00:00",
            ["Platform:Outbox:PoisonedRetention"] = "7.00:00:00",
        });
        builder.Services.AddSingleton<IPlatformModule, McpModule>();
        builder.Services.AddSingleton(new McpOptions { ExposedTools = exposed.Select(name => new ToolName(name)).ToHashSet() });
        builder.Services.AddSingleton<IPermissionCatalog>(new Catalog());
        builder.Services.AddSingleton<IPermissionProvider>(new Permissions(grants ?? [Read, Write], providerError));
        builder.Services.AddSingleton<IAuthenticationProvider>(new HeaderAuthentication());
        register(builder.Services);
        builder.Services.AddSingleton<IAuditSink>(audit);
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.AddPlatformWebHost();

        var app = builder.Build();
        app.MapPlatformMcp();
        await app.StartAsync();
        return new Harness(app, audit, new Uri(app.Urls.First()));
    }

    /// <summary>Connects as the named principal, or anonymously.</summary>
    internal async Task<McpClient> ConnectAsync(string? principal = "alice")
    {
        var options = new HttpClientTransportOptions
        {
            Endpoint = new Uri(address, "/mcp"),
            TransportMode = HttpTransportMode.StreamableHttp,
        };
        if (principal is not null)
        {
            options.AdditionalHeaders = new Dictionary<string, string> { [PrincipalHeader] = principal };
        }

        return await McpClient.CreateAsync(new HttpClientTransport(options), cancellationToken: CancellationToken.None);
    }

    internal HttpClient NewHttpClient(string principal)
    {
        var client = new HttpClient { BaseAddress = address };
        client.DefaultRequestHeaders.Add(PrincipalHeader, principal);
        return client;
    }

    internal static HttpRequestMessage JsonRpc(string? session, object message)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/mcp") { Content = JsonContent.Create(message) };
        request.Headers.Accept.Add(new("application/json"));
        request.Headers.Accept.Add(new("text/event-stream"));
        if (session is not null)
        {
            request.Headers.Add("Mcp-Session-Id", session);
        }

        return request;
    }

    public async ValueTask DisposeAsync() => await app.DisposeAsync();

    internal sealed class Sink : IAuditSink
    {
        private readonly List<AuditEvent> _received = [];

        public string Name => "bridge-tests";

        public bool IsDurable => true;

        internal IReadOnlyList<AuditEvent> Received
        {
            get { lock (_received) { return [.. _received]; } }
        }

        internal bool Failing { get; set; }

        public Task<Result<AuditError>> WriteAsync(AuditEvent auditEvent, CancellationToken cancellationToken)
        {
            // As a sink that writes over a network would.
            cancellationToken.ThrowIfCancellationRequested();
            if (Failing)
            {
                return Task.FromResult(Result<AuditError>.Failure(AuditError.SinkUnavailable(Name)));
            }

            lock (_received)
            {
                _received.Add(auditEvent);
            }

            return Task.FromResult(Result<AuditError>.Success());
        }
    }

    private sealed class Catalog : IPermissionCatalog
    {
        public IReadOnlyCollection<PermissionName> Declares { get; } = [Read, Write];
    }

    private sealed class Permissions(IReadOnlyCollection<PermissionName> grants, AuthorizationError? error) : IPermissionProvider
    {
        public PermissionProviderName Name { get; } = new("bridge-tests");

        public Task<Result<IReadOnlySet<PermissionName>, AuthorizationError>> GrantsAsync(
            Principal principal, TenantId tenant, ResourceRef? resource, CancellationToken cancellationToken) =>
            Task.FromResult(error is not null
                ? Result<IReadOnlySet<PermissionName>, AuthorizationError>.Failure(error)
                : Result<IReadOnlySet<PermissionName>, AuthorizationError>.Success(
                    principal.Kind == PrincipalKind.Anonymous ? new HashSet<PermissionName>() : grants.ToHashSet()));
    }

    private sealed class HeaderAuthentication : IAuthenticationProvider
    {
        public string Name => "bridge-tests";

        public Task<Result<Principal, AuthenticationError>> AuthenticateAsync(
            IAuthenticationRequest request, CancellationToken cancellationToken)
        {
            var principal = request.Headers.TryGetValue(PrincipalHeader, out var values) && values.Count > 0
                ? new Principal(new PrincipalId("test", values[0]), PrincipalKind.Account, values[0], null)
                : Principal.Anonymous;
            return Task.FromResult(Result<Principal, AuthenticationError>.Success(principal));
        }
    }
}

/// <summary>A synthetic contract provider with one read tool, <c>read_note</c>, and one write tool,
/// <c>write_note</c>.</summary>
internal static class Notes
{
    internal const string Input =
        """{"type":"object","additionalProperties":false,"required":["id"],"properties":{"id":{"type":"string","maxLength":32}}}""";

    internal const string Output =
        """{"type":"object","additionalProperties":false,"required":["text"],"properties":{"text":{"type":"string"}}}""";

    internal static Provider Provider(
        ToolHandler? handler = null, int timeoutMs = 30000, int maxResultBytes = 4096, string id = "notes", string prefix = "")
    {
        handler ??= (arguments, _) => ValueTask.FromResult(Result($"note {arguments.GetProperty("id").GetString()}"));
        return new Provider
        {
            Descriptor = Descriptor(id, Tool(prefix + "read_note", "read", "Sample.Notes.Read", timeoutMs, maxResultBytes),
                Tool(prefix + "write_note", "write", "Sample.Notes.Write", timeoutMs, maxResultBytes)),
            Handlers = new Dictionary<string, ToolHandler>
            {
                [prefix + "read_note"] = handler,
                [prefix + "write_note"] = handler,
            },
        };
    }

    internal static JsonElement Descriptor(string id, params string[] tools) => JsonElement.Parse(
        $$"""{"contractVersion":"1.0","provider":{"id":"{{id}}","title":"Notes"},"tools":[{{string.Join(',', tools)}}]}""");

    internal static string Tool(
        string name, string effect, string permission, int timeoutMs = 30000, int maxResultBytes = 4096,
        string input = Input, string output = Output) =>
        $$$"""{"name":"{{{name}}}","title":"The {{{name}}}","description":"Does {{{name}}}.","inputSchema":{{{input}}},"outputSchema":{{{output}}},"effect":"{{{effect}}}","permission":"{{{permission}}}","output":{"untrusted":false},"limits":{"timeoutMs":{{{timeoutMs}}},"maxResultBytes":{{{maxResultBytes}}}}}""";

    internal static JsonElement Result(string text) => JsonSerializer.SerializeToElement(new { text });
}
