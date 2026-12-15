using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;
using OpenIddict.Core;
using OpenIddict.Server;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace SubZeroDev.Platform.Issuer;

/// <summary>The optional bundled issuer: OpenID Connect authorization code with a proof key, for the
/// accounts its administrator enrols (<c>design/issuer/</c>). The host's bearer provider takes its
/// keys from it in-process (I-I22); the issuer widens no seam and changes no default scheme (I-K9).</summary>
internal sealed class IssuerModule : IPlatformModule
{
    /// <inheritdoc/>
    public ModuleName Name { get; } = new("Issuer");

    // No dependency on Identity: a module references no other module (I-C7). The host composes both.
    /// <inheritdoc/>
    public IReadOnlyCollection<ModuleName> DependsOn { get; } = [];

    private static X509Certificate2? LoadKeyProtection(IssuerSettings settings)
    {
        if (settings.KeyProtectionCertificate is null)
        {
            return null;
        }

        try
        {
            return IssuerKeyRing.LoadCertificate(settings.KeyProtectionCertificate);
        }
        catch (IssuerKeyRingException exception)
        {
            throw new PlatformStartupException(HostStartupError.Configuration(
                ConfigurationError.InvalidSetting($"{IssuerSettings.SectionPath}:KeyProtectionCertificate", exception.Message)));
        }
    }

    /// <inheritdoc/>
    public void Register(IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        var configuration = services
            .LastOrDefault(descriptor => descriptor.ServiceType == typeof(IConfiguration))
            ?.ImplementationInstance as IConfiguration
            ?? throw new PlatformStartupException(HostStartupError.Configuration(
                ConfigurationError.MissingRequiredSetting($"{IssuerSettings.SectionPath}:Issuer", "the host's configuration")));

        var settings = IssuerSettings.Read(configuration);
        services.AddSingleton(settings);

        services.AddDbContext<IssuerDbContext>(options => IssuerDbContext.Configure(options, settings.DatabasePath));

        // The host's Data Protection persists in the issuer's key ring, so a backup of the data
        // directory carries every key that protects something in it. On Windows the ring itself is
        // protected for the current user, or by KeyProtectionCertificate when the operator names one
        // (service mode: the host's account and the administrator open the same ring).
        IssuerKeyRing.Add(services, settings.KeyRingDirectory, LoadKeyProtection(settings));

        services.AddIdentityCore<IssuerUser>(options =>
            {
                options.Lockout.AllowedForNewUsers = true;
                options.Lockout.MaxFailedAccessAttempts = 5;
                options.Lockout.DefaultLockoutTimeSpan = TimeSpan.FromMinutes(15);
                options.User.RequireUniqueEmail = false;
                options.Tokens.AuthenticatorTokenProvider = IssuerAuthenticatorTokenProvider.Name;
            })
            .AddSignInManager()
            .AddEntityFrameworkStores<IssuerDbContext>()
            .AddTokenProvider<IssuerAuthenticatorTokenProvider>(IssuerAuthenticatorTokenProvider.Name);

        // Identity's store, but with authenticator keys protected at rest (I-K6).
        services.Replace(ServiceDescriptor.Scoped<IUserStore<IssuerUser>, IssuerUserStore>());

        // Schemes are added without defaults: the issuer's cookies authenticate only where its own
        // endpoints ask for them by name (I-K9).
        services.AddAuthentication().AddIdentityCookies(cookies =>
        {
            cookies.ApplicationCookie?.Configure(cookie =>
            {
                cookie.Cookie.Name = "__Host-issuer";
                cookie.Cookie.Path = "/";
                cookie.Cookie.SecurePolicy = CookieSecurePolicy.Always;
                cookie.Cookie.HttpOnly = true;
                cookie.Cookie.SameSite = SameSiteMode.Lax;
                cookie.ExpireTimeSpan = IssuerSettings.SessionLifetime;
                cookie.SlidingExpiration = false;
                cookie.LoginPath = "/account/sign-in";
            });
            cookies.TwoFactorUserIdCookie?.Configure(cookie =>
            {
                cookie.Cookie.SecurePolicy = CookieSecurePolicy.Always;
                cookie.Cookie.HttpOnly = true;
                cookie.Cookie.SameSite = SameSiteMode.Strict;
            });
            cookies.TwoFactorRememberMeCookie?.Configure(cookie => cookie.Cookie.SecurePolicy = CookieSecurePolicy.Always);
            cookies.ExternalCookie?.Configure(cookie => cookie.Cookie.SecurePolicy = CookieSecurePolicy.Always);
        });

        // The session is re-checked against the account's security stamp on every request that
        // reads it, so a reset ends it at once rather than at the next half-hourly validation (I-K4).
        services.Configure<SecurityStampValidatorOptions>(options => options.ValidationInterval = TimeSpan.Zero);

        // The issuer's session, its stamp checks and its tokens all read the host's clock, so one
        // instant decides when a session, a code or a refresh-token chain ends.
        services.AddSingleton<IConfigureOptions<SecurityStampValidatorOptions>, IssuerTime>();
        services.AddSingleton<IConfigureOptions<CookieAuthenticationOptions>, IssuerTime>();
        services.AddSingleton<IConfigureOptions<OpenIddictServerOptions>, IssuerTime>();
        services.AddSingleton<IConfigureOptions<OpenIddictCoreOptions>, IssuerTime>();

        services.AddAntiforgery(options =>
        {
            options.Cookie.SecurePolicy = CookieSecurePolicy.Always;
            options.Cookie.SameSite = SameSiteMode.Strict;
        });

        services.AddOpenIddict()
            .AddCore(core => core.UseEntityFrameworkCore().UseDbContext<IssuerDbContext>())
            .AddServer(server =>
            {
                server.SetIssuer(settings.Issuer);
                server.SetAuthorizationEndpointUris("connect/authorize")
                    .SetTokenEndpointUris("connect/token")
                    .SetEndSessionEndpointUris("connect/endsession")
                    .SetRevocationEndpointUris("connect/revoke");

                // The key set is the issuer's own endpoint, so it publishes a key before OpenIddict
                // signs with it and after OpenIddict stops (I-K5). Discovery still names it.
                server.SetJsonWebKeySetEndpointUris(Array.Empty<string>());
                server.AddEventHandler<OpenIddictServerEvents.HandleConfigurationRequestContext>(handler => handler
                    .UseInlineHandler(context =>
                    {
                        context.JsonWebKeySetEndpoint = new Uri(settings.Issuer, IssuerEndpoints.KeySetPath);
                        return default;
                    })
                    .SetOrder(OpenIddictServerHandlers.Discovery.AttachEndpoints.Descriptor.Order + 1_000)
                    .SetType(OpenIddictServerHandlerType.Custom));

                server.AllowAuthorizationCodeFlow().RequireProofKeyForCodeExchange();

                // Refresh tokens are references to a stored row, so a reset or a revocation reaches
                // them. Each is redeemable once (no reuse leeway) and the chain keeps the expiry of
                // its first token (I-K4).
                server.AllowRefreshTokenFlow()
                    .UseReferenceRefreshTokens()
                    .SetRefreshTokenLifetime(IssuerSettings.RefreshTokenLifetime)
                    .DisableSlidingRefreshTokenExpiration()
                    .SetRefreshTokenReuseLeeway(null);
                server.Configure(options => options.CodeChallengeMethods.Remove(CodeChallengeMethods.Plain));

                // Signed, never encrypted, so the host's bearer provider validates them as it would
                // any issuer's (I-K4).
                server.DisableAccessTokenEncryption();
                server.SetAccessTokenLifetime(IssuerSettings.AccessTokenLifetime);
                server.RegisterScopes(Scopes.OpenId, Scopes.Profile, Scopes.OfflineAccess);

                server.UseAspNetCore()
                    .EnableAuthorizationEndpointPassthrough()
                    .EnableTokenEndpointPassthrough()
                    .EnableEndSessionEndpointPassthrough();
            });

        services.TryAddSingleton<IssuerKeyStore>();
        services.AddSingleton<IOptionsChangeTokenSource<OpenIddictServerOptions>>(
            provider => provider.GetRequiredService<IssuerKeyStore>());
        services.AddSingleton<IStartupFilter, IssuerKeyCheck>();
        services.AddSingleton<IConfigureOptions<OpenIddictServerOptions>, IssuerServerKeys>();
        services.AddSingleton<IBearerKeySource, IssuerKeySource>();
        services.AddSingleton<IHealthCheck, IssuerReadinessCheck>();
    }

    /// <inheritdoc/>
    public async Task InitializeAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(services);

        // An unreadable key ring stops the host here with its named reason; nothing is minted over it.
        services.GetRequiredService<IssuerKeyStore>().EnsureReady();

        var settings = services.GetRequiredService<IssuerSettings>();
        await using var scope = services.CreateAsyncScope();
        await IssuerClients.SyncAsync(
            scope.ServiceProvider.GetRequiredService<IOpenIddictApplicationManager>(), settings, cancellationToken)
            .ConfigureAwait(false);
    }
}

/// <summary>Makes the registered clients match configuration: each configured client is created or
/// updated, and a client no longer configured is deleted (I-K8).</summary>
internal static class IssuerClients
{
    internal static async Task SyncAsync(
        IOpenIddictApplicationManager applications,
        IssuerSettings settings,
        CancellationToken cancellationToken)
    {
        foreach (var client in settings.Clients)
        {
            var descriptor = Describe(client);
            var existing = await applications.FindByClientIdAsync(client.ClientId, cancellationToken).ConfigureAwait(false);
            if (existing is null)
            {
                await applications.CreateAsync(descriptor, cancellationToken).ConfigureAwait(false);
            }
            else
            {
                await applications.UpdateAsync(existing, descriptor, cancellationToken).ConfigureAwait(false);
            }
        }

        var configured = settings.Clients.Select(client => client.ClientId).ToHashSet(StringComparer.Ordinal);
        var stale = new List<object>();
        await foreach (var application in applications.ListAsync(count: null, offset: null, cancellationToken).ConfigureAwait(false))
        {
            var clientId = await applications.GetClientIdAsync(application, cancellationToken).ConfigureAwait(false);
            if (clientId is null || !configured.Contains(clientId))
            {
                stale.Add(application);
            }
        }

        foreach (var application in stale)
        {
            await applications.DeleteAsync(application, cancellationToken).ConfigureAwait(false);
        }
    }

    private static OpenIddictApplicationDescriptor Describe(IssuerClientSettings client)
    {
        var descriptor = new OpenIddictApplicationDescriptor
        {
            ClientId = client.ClientId,
            ClientType = ClientTypes.Public,
            ApplicationType = client.Kind == IssuerClientKind.Native ? ApplicationTypes.Native : ApplicationTypes.Web,
            ConsentType = ConsentTypes.Implicit,
            DisplayName = client.ClientId,
        };

        descriptor.Permissions.UnionWith(
        [
            Permissions.Endpoints.Authorization,
            Permissions.Endpoints.Token,
            Permissions.Endpoints.EndSession,
            Permissions.Endpoints.Revocation,
            Permissions.GrantTypes.AuthorizationCode,
            Permissions.GrantTypes.RefreshToken,
            Permissions.ResponseTypes.Code,
            Permissions.Scopes.Profile,
        ]);
        descriptor.Requirements.Add(Requirements.Features.ProofKeyForCodeExchange);

        foreach (var uri in client.RedirectUris)
        {
            descriptor.RedirectUris.Add(uri);
        }

        foreach (var uri in client.PostLogoutRedirectUris)
        {
            descriptor.PostLogoutRedirectUris.Add(uri);
        }

        return descriptor;
    }
}

/// <summary>The registration and mapping calls a host makes to take the issuer.</summary>
public static class IssuerExtensions
{
    /// <summary>Takes the issuer module. Call before <c>AddPlatformWebHost</c>, like any module; the
    /// issuer is configured from <c>Platform:Issuer</c>.</summary>
    /// <param name="services">The service collection.</param>
    /// <returns>The same collection, so calls chain.</returns>
    public static IServiceCollection AddPlatformIssuer(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.TryAddEnumerable(ServiceDescriptor.Singleton<IPlatformModule, IssuerModule>());
        return services;
    }

    /// <summary>Maps the issuer's endpoints: <c>/connect/*</c>, <c>/account/*</c> and the key set at
    /// <c>/.well-known/jwks</c>. The discovery document is served by the issuer's middleware. Call it
    /// before any catch-all route.</summary>
    /// <param name="endpoints">The endpoint route builder.</param>
    /// <returns>The same builder, so calls chain.</returns>
    public static IEndpointRouteBuilder MapPlatformIssuer(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        IssuerEndpoints.Map(endpoints);
        AccountPages.Map(endpoints);
        return endpoints;
    }
}

/// <summary>Points the issuer's session cookie, its security-stamp checks and OpenIddict at the
/// host's clock. Other schemes keep their own time.</summary>
internal sealed class IssuerTime(IClock clock) :
    TimeProvider,
    IConfigureNamedOptions<CookieAuthenticationOptions>,
    IConfigureOptions<SecurityStampValidatorOptions>,
    IConfigureOptions<OpenIddictServerOptions>,
    IConfigureOptions<OpenIddictCoreOptions>
{
    /// <inheritdoc/>
    public override DateTimeOffset GetUtcNow() => clock.UtcNow;

    /// <inheritdoc/>
    public void Configure(string? name, CookieAuthenticationOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (name == IdentityConstants.ApplicationScheme)
        {
            options.TimeProvider = this;
        }
    }

    /// <inheritdoc/>
    public void Configure(CookieAuthenticationOptions options) => Configure(Options.DefaultName, options);

    /// <inheritdoc/>
    public void Configure(SecurityStampValidatorOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.TimeProvider = this;
    }

    /// <inheritdoc/>
    public void Configure(OpenIddictServerOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.TimeProvider = this;
    }

    /// <inheritdoc/>
    public void Configure(OpenIddictCoreOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.TimeProvider = this;
    }
}
