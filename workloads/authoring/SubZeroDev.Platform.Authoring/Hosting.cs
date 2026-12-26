using Microsoft.Extensions.DependencyInjection.Extensions;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Audit;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.Identity;
using SubZeroDev.Platform.Mcp;
using SubZeroDev.Platform.Persistence;
using SubZeroDev.Platform.SignIn;

namespace SubZeroDev.Platform.Authoring;

/// <summary>The service's composition, shared by the program and its tests.</summary>
internal static class AuthoringHosting
{
    /// <summary>The bearer provider an AI client's token is verified by. Its audience is this server
    /// alone, so no other service's token is accepted and this one is accepted nowhere else.</summary>
    public const string AssistantProvider = "Platform:Identity:Bearer:Assistant";

    /// <summary>Where the web page's sign-in is configured; without it there is no page.</summary>
    private const string WebSignIn = "SubZeroDev:SignIn:" + WebApi.SignInMethod;

    private const string McpPath = "/mcp";
    private const string MetadataPath = "/.well-known/oauth-protected-resource";

    public static void AddAuthoringModules(this IServiceCollection services)
    {
        services.AddSingleton<IPlatformModule, AuthoringModule>();
        services.AddSingleton<IPlatformModule, AuditModule>();
    }

    public static void AddAuthoring(this WebApplicationBuilder builder)
    {
        var configuration = builder.Configuration;
        var game = configuration.GetSection("Authoring:GameService").Get<GameServiceOptions>() ?? new GameServiceOptions();
        var mcp = configuration.GetSection("Authoring:Mcp").Get<McpServerSettings>() ?? new McpServerSettings();
        var errors = game.Validate().ToList();
        if (mcp.PublicUrl is not { IsAbsoluteUri: true })
        {
            errors.Add("'Authoring:Mcp:PublicUrl' must be an absolute URI.");
        }

        if (string.IsNullOrWhiteSpace(configuration[AssistantProvider + ":Issuer"]))
        {
            errors.Add($"'{AssistantProvider}:Issuer' is required.");
        }

        var audiences = Audiences(configuration);
        var web = configuration.GetSection(WebSignIn).Exists();
        if (web && (configuration["Authoring:Web:Audience"] is not { Length: > 0 } page
            || !audiences.Contains(page, StringComparer.Ordinal)
            || audiences.Count < 2))
        {
            errors.Add($"'Authoring:Web:Audience' must be one of '{AssistantProvider}:Audiences', beside an AI client's.");
        }

        if (errors.Count > 0)
        {
            throw new InvalidOperationException("Configuration is invalid: " + string.Join(" ", errors));
        }

        var services = builder.Services;
        services.AddSingleton(game);
        services.AddSingleton(mcp);
        services.AddSingleton(configuration.GetSection("Authoring:Candidates").Get<CandidateOptions>() ?? new CandidateOptions());
        services.AddSingleton(configuration.GetSection("Authoring:HourlyLimits").Get<HourlyLimits>() ?? new HourlyLimits());
        services.TryAddSingleton(TimeProvider.System);
        // No redirect is followed: an assertion signed for one path never travels to another.
        services.TryAddSingleton<IGameService>(provider => new SignedGameService(
            new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false })
            {
                Timeout = System.Threading.Timeout.InfiniteTimeSpan,
            },
            provider.GetRequiredService<GameServiceOptions>(),
            provider.GetRequiredService<TimeProvider>()));

        var generation = configuration.GetSection("Authoring:Generation").Get<GenerationOptions>() ?? new GenerationOptions();
        services.AddSingleton(generation);
        if (!string.IsNullOrWhiteSpace(generation.AnthropicApiKeyPath))
        {
            var apiKey = File.ReadAllText(generation.AnthropicApiKeyPath).Trim();
            services.AddSingleton<IModelProvider>(AnthropicModelProvider.Create(apiKey, generation.RequestTimeout));
        }

        var memberKeys = configuration.GetSection("Authoring:MemberKeys").Get<MemberKeyOptions>() ?? new MemberKeyOptions();
        services.AddSingleton(memberKeys);
        if (!string.IsNullOrWhiteSpace(memberKeys.SecretPath))
        {
            services.AddSingleton(KeyVault.Open(memberKeys.SecretPath));
        }

        services.AddHostedService<RunWorker>();

        services.AddSingleton<IPlatformModule, IdentityModule>();
        services.AddSingleton<IPlatformModule, McpModule>();
        services.AddSingleton(new McpOptions { ExposedTools = AuthoringTools.Names });
        services.AddSingleton<AuthoringTools>();
        services.AddSingleton<IToolProducer>(provider => provider.GetRequiredService<AuthoringTools>());
        services.AddSingleton<IToolInvoker>(provider => provider.GetRequiredService<AuthoringTools>());
        services.AddSingleton<IPermissionCatalog, AuthoringPermissions>();
        services.AddSingleton<IPermissionProvider, AuthoringPermissions>();
        // Ahead of Platform's own filter, so its refusal of a bad token is challenged too.
        services.AddSingleton<IStartupFilter>(new ChallengeFilter(mcp.PublicUrl!));

        if (web)
        {
            services.AddPlatformSignIn();
        }

        builder.AddPlatformWebHost();
        services.AddPlatformPersistence();
    }

    public static void MapAuthoring(this WebApplication app)
    {
        var publicUrl = app.Services.GetRequiredService<McpServerSettings>().PublicUrl!.AbsoluteUri.TrimEnd('/');
        var issuer = app.Configuration[AssistantProvider + ":Issuer"]!;

        // Where an AI client learns which server signs the member in (RFC 9728).
        foreach (var path in new[] { MetadataPath, MetadataPath + McpPath })
        {
            app.MapGet(path, () => Results.Json(new Dictionary<string, object>
            {
                ["resource"] = publicUrl + McpPath,
                ["authorization_servers"] = new[] { issuer },
                ["bearer_methods_supported"] = new[] { "header" },
            })).ExemptFromPlatformAuthorization("Public OAuth metadata, read before there is a token.");
        }

        MapDeployed(app);

        // One provider verifies both clients' tokens; which of them a token may use is its audience.
        var page = app.Configuration["Authoring:Web:Audience"];
        var assistant = Audiences(app.Configuration).Where(audience => audience != page).ToList();
        app.Use(async (context, next) =>
        {
            var principal = context.RequestServices.GetRequiredService<ICurrentPrincipal>().Current;
            if (context.Request.Path.StartsWithSegments(McpPath) && !assistant.Any(principal.IsFor))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return;
            }

            await next(context).ConfigureAwait(false);
        });
        app.MapPlatformMcp(McpPath);
        if (app.Configuration.GetSection(WebSignIn).Exists())
        {
            WebApi.Map(app, page!, issuer);
        }
    }

    /// <summary>The commit this build came from, which a deploy waits to see. Without one the answer is
    /// 503, so an unlabelled build is never taken for the one rolled out.</summary>
    private static void MapDeployed(WebApplication app)
    {
        var revision = app.Configuration["Authoring:Revision"] is { Length: > 0 } set ? set : null;
        app.MapGet("/health/deployed", () => Results.Json(
            new { revision, status = revision is null ? "Unhealthy" : "Healthy" },
            statusCode: revision is null ? StatusCodes.Status503ServiceUnavailable : StatusCodes.Status200OK))
            .ExemptFromPlatformAuthorization("The deployed revision, read by the deploy before anyone signs in.");
    }

    private static List<string> Audiences(IConfiguration configuration) =>
        [.. configuration.GetSection(AssistantProvider + ":Audiences").GetChildren().Select(child => child.Value).OfType<string>()];

    /// <summary>Says on every 401 from the MCP endpoint where to find the sign-in server.</summary>
    private sealed class ChallengeFilter(Uri publicUrl) : IStartupFilter
    {
        private readonly string challenge =
            $"Bearer resource_metadata=\"{publicUrl.AbsoluteUri.TrimEnd('/')}{MetadataPath}{McpPath}\"";

        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((context, rest) =>
            {
                if (context.Request.Path.StartsWithSegments(McpPath))
                {
                    context.Response.OnStarting(() =>
                    {
                        if (context.Response.StatusCode == StatusCodes.Status401Unauthorized)
                        {
                            context.Response.Headers.WWWAuthenticate = challenge;
                        }

                        return Task.CompletedTask;
                    });
                }

                return rest(context);
            });
            next(app);
        };
    }
}
