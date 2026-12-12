using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Hosting;

namespace SubZeroDev.Platform.Identity;

/// <summary>D5-S9's module: authentication providers and the mapping from an authentication result
/// to a principal. Owns no entity type, no context and no migration — Identity is not a directory
/// (<c>20-contract.md</c> §1), and a consumer never registers this module without also registering
/// at least one <see cref="IAuthenticationProvider"/> naming an issuer it trusts, which this type
/// deliberately does not do on the consumer's behalf.</summary>
/// <remarks>The one module an <see cref="CompositionProfile.AuthenticatedTransport"/> host may compose:
/// it registers authentication providers and their key-set health, keeps no state, writes no audit
/// record and grants no permission (I-C15).</remarks>
public sealed class IdentityModule : IPlatformModule, Core.ITransportCompatibleModule
{
    /// <inheritdoc/>
    public ModuleName Name { get; } = new("Identity");

    /// <inheritdoc/>
    public IReadOnlyCollection<ModuleName> DependsOn { get; } = [];

    /// <inheritdoc/>
    public void Register(IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        // Modules are composed before the container exists and Register is handed no configuration,
        // so the host's own instance is read from the collection, where AddPlatformHost put it. A
        // collection that carries none has no generic-path sections to read: no provider, no failure.
        var configuration = services
            .LastOrDefault(descriptor => descriptor.ServiceType == typeof(IConfiguration))
            ?.ImplementationInstance as IConfiguration;
        if (configuration is null)
        {
            return;
        }

        // Every section is validated before any provider is registered or any key is used, so a
        // defect leaves nothing behind (I-I10, settings half).
        var settings = BearerSettings.ReadAll(configuration);
        if (!settings.IsSuccess)
        {
            throw new PlatformStartupException(HostStartupError.Configuration(settings.Error));
        }

        // One feed per refreshing provider, shared by its start-up read and its refresh work, so
        // a host source is resolved once. Discovery and host sources share the cache, health and
        // schedule; only where the document comes from differs (I-I22).
        var refreshing = new List<(BearerSettings Settings, KeySetCache Cache)>();
        foreach (var provider in settings.Value)
        {
            var cache = provider.Refreshes ? new KeySetCache() : null;
            services.AddSingleton<IAuthenticationProvider>(
                new ConfiguredBearerAuthenticationProvider(provider, cache: cache));
            services.AddSingleton<IHealthCheck>(new KeySetHealthCheck(provider.Name, cache));

            if (cache is not null)
            {
                refreshing.Add((provider, cache));
            }
        }

        if (refreshing.Count > 0)
        {
            services.TryAddSingleton(DiscoveryTransport.Default);
            services.AddSingleton(sp => new KeySetFeeds(
                [.. refreshing.Select(entry => new KeySetFeed(entry.Settings, entry.Cache, sp))]));
            foreach (var (provider, _) in refreshing)
            {
                services.AddSingleton<IBackgroundWork>(sp =>
                {
                    var feed = sp.GetRequiredService<KeySetFeeds>().For(provider);
                    return new KeyRefreshWork(provider, feed.RefreshAsync);
                });
            }

            services.AddSingleton<IHostedService>(sp =>
                new KeyDiscoveryStartup(sp.GetRequiredService<KeySetFeeds>().All));
        }
    }
}
