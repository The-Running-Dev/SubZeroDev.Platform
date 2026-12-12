using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.IdentityModel.Tokens;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;

namespace SubZeroDev.Platform.Identity;

/// <summary>Where a discovery fetch gets its connection from. A seam so a test observes every
/// outbound request; the default is a plain handler that follows no redirect.</summary>
internal sealed class DiscoveryTransport(Func<HttpMessageHandler> create)
{
    internal static DiscoveryTransport Default { get; } =
        new(() => new SocketsHttpHandler { AllowAutoRedirect = false });

    internal HttpMessageHandler Create() => create();
}

/// <summary>One discovery provider's cached key set. Replaced whole, never edited, so a reader sees
/// either the previous set or the next and never a mixture (I-I9).</summary>
internal sealed class KeySetCache
{
    private volatile JsonWebKeySet? _current;
    private volatile bool _lastFetchFailed;

    internal JsonWebKeySet? Current => _current;

    internal bool LastFetchFailed => _lastFetchFailed;

    internal void Replace(JsonWebKeySet keys)
    {
        _current = keys;
        _lastFetchFailed = false;
    }

    internal void RecordFailure() => _lastFetchFailed = true;
}

/// <summary>Fetches one issuer's key set through its discovery document. Only ever called from
/// startup and from the refresh work item, never while a request is authenticated (I-I8).</summary>
internal static class KeyFetcher
{
    /// <summary>The bound on one fetch, discovery document and key set together. Fixed, not a setting.</summary>
    internal static readonly TimeSpan Timeout = TimeSpan.FromSeconds(30);

    private const int MaximumResponseBytes = 1024 * 1024;

    /// <summary>Fetches and, on success, replaces the cached set. Any failure keeps the previous set
    /// and is recorded; only cancellation of <paramref name="cancellationToken"/> escapes.</summary>
    internal static async Task RefreshAsync(
        BearerSettings settings,
        KeySetCache cache,
        DiscoveryTransport transport,
        CancellationToken cancellationToken,
        TimeSpan? timeout = null)
    {
        using var bound = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        bound.CancelAfter(timeout ?? Timeout);

        try
        {
            using var client = new HttpClient(transport.Create(), disposeHandler: true)
            {
                Timeout = System.Threading.Timeout.InfiniteTimeSpan,
                MaxResponseContentBufferSize = MaximumResponseBytes,
            };

            var document = await client.GetStringAsync(settings.Discovery, bound.Token).ConfigureAwait(false);
            using var parsed = JsonDocument.Parse(document);
            var root = parsed.RootElement;

            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("issuer", out var issuer)
                || issuer.ValueKind != JsonValueKind.String
                || !string.Equals(issuer.GetString(), settings.DiscoveryIssuer, StringComparison.Ordinal)
                || !root.TryGetProperty("jwks_uri", out var jwksUri)
                || jwksUri.ValueKind != JsonValueKind.String
                || !Uri.TryCreate(jwksUri.GetString(), UriKind.Absolute, out var jwks)
                || jwks.Scheme != Uri.UriSchemeHttps)
            {
                cache.RecordFailure();
                return;
            }

            var keys = BearerSettings.ParseKeySet(
                await client.GetStringAsync(jwks, bound.Token).ConfigureAwait(false), out _);
            if (keys is null)
            {
                cache.RecordFailure();
                return;
            }

            cache.Replace(keys);
        }
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            cache.RecordFailure();
        }
    }
}

/// <summary>Reads one provider's key set from the host's <see cref="IBearerKeySource"/>. The same
/// rules as a discovery fetch: bounded by <see cref="KeyFetcher.Timeout"/>, public keys only, and any
/// failure keeps the previous set and is recorded (I-I22).</summary>
internal static class HostKeyReader
{
    internal static async Task RefreshAsync(
        IBearerKeySource source,
        KeySetCache cache,
        CancellationToken cancellationToken,
        TimeSpan? timeout = null)
    {
        using var bound = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        bound.CancelAfter(timeout ?? KeyFetcher.Timeout);

        try
        {
            // WaitAsync bounds a source that ignores its token as well as one that honours it.
            var document = await source.GetKeySetAsync(bound.Token).AsTask().WaitAsync(bound.Token).ConfigureAwait(false);
            var keys = document is null ? null : BearerSettings.ParseKeySet(document, out _);
            if (keys is null)
            {
                cache.RecordFailure();
                return;
            }

            cache.Replace(keys);
        }
        catch (Exception) when (!cancellationToken.IsCancellationRequested)
        {
            cache.RecordFailure();
        }
    }
}

/// <summary>Finds the one <see cref="IBearerKeySource"/> serving a <c>KeySource: Host</c>
/// provider. None, or more than one, is a configuration error that fails start-up (I-I22).</summary>
internal static class HostKeySources
{
    internal static IBearerKeySource Find(IEnumerable<IBearerKeySource> sources, BearerSettings settings)
    {
        var matching = sources
            .Where(source => string.Equals(source.Provider, settings.Name, StringComparison.OrdinalIgnoreCase))
            .Take(2)
            .ToList();

        return matching.Count switch
        {
            1 => matching[0],
            0 => throw Misconfigured(settings, "no IBearerKeySource is registered for this provider"),
            _ => throw Misconfigured(settings, "more than one IBearerKeySource is registered for this provider"),
        };
    }

    private static PlatformStartupException Misconfigured(BearerSettings settings, string constraint) =>
        new(HostStartupError.Configuration(ConfigurationError.InvalidSetting(
            $"{BearerSettings.SectionPath}:{settings.Name}:KeySource", constraint)));
}

/// <summary>How one refreshing provider fills its cache: by discovery, or from the host's key
/// source, resolved when first needed so a missing source fails start-up and not composition's
/// container build.</summary>
internal sealed class KeySetFeed(BearerSettings settings, KeySetCache cache, IServiceProvider services)
{
    private IBearerKeySource? _source;

    internal BearerSettings Settings => settings;

    internal KeySetCache Cache => cache;

    /// <summary>Resolves the host source, if this provider has one. Called once at start-up, before
    /// the first read, so a missing source stops the host there.</summary>
    internal void Resolve()
    {
        if (settings.HostKeys)
        {
            _source ??= HostKeySources.Find(services.GetServices<IBearerKeySource>(), settings);
        }
    }

    internal Task RefreshAsync(CancellationToken cancellationToken)
    {
        if (settings.HostKeys)
        {
            Resolve();
            return HostKeyReader.RefreshAsync(_source!, cache, cancellationToken);
        }

        return KeyFetcher.RefreshAsync(settings, cache, services.GetRequiredService<DiscoveryTransport>(), cancellationToken);
    }
}

/// <summary>The recurring refresh of one discovery or host-source provider's key set. Takes no
/// lease and writes nothing durable: every instance holds its own cache (I-I9).</summary>
internal sealed class KeyRefreshWork(BearerSettings settings, Func<CancellationToken, Task> refresh)
    : IBackgroundWork
{
    internal KeyRefreshWork(BearerSettings settings, KeySetCache cache, DiscoveryTransport transport)
        : this(settings, token => KeyFetcher.RefreshAsync(settings, cache, transport, token))
    {
    }

    public BackgroundWorkName Name { get; } = new($"platform.identity.key-refresh:{settings.Name}");

    public HostRoles Roles => HostRoles.Both;

    public TimeSpan Interval => settings.KeyRefreshInterval;

    public bool RequiresLease => false;

    public Task TickAsync(CancellationToken cancellationToken) => refresh(cancellationToken);
}

/// <summary>Readiness of one provider's key set: Unhealthy with none, Degraded when the last fetch
/// failed, Healthy otherwise. A fixed-key provider has no cache and is always healthy.</summary>
internal sealed class KeySetHealthCheck(string provider, KeySetCache? cache) : IHealthCheck
{
    public HealthCheckName Name { get; } = new($"platform.identity.key-set:{provider}");

    public HealthCheckKind Kind => HealthCheckKind.Readiness;

    public HealthCheckCriticality Criticality => HealthCheckCriticality.Required;

    public TimeSpan Timeout => TimeSpan.FromSeconds(5);

    public bool TouchesExternalDependency => false;

    public Task<HealthCheckResult> CheckAsync(CancellationToken cancellationToken)
    {
        var (status, detail) = cache switch
        {
            null => (HealthStatus.Healthy, (string?)null),
            { Current: null } => (HealthStatus.Unhealthy, "no key set has been fetched"),
            { LastFetchFailed: true } => (HealthStatus.Degraded, "the last key fetch failed; the previous set is in use"),
            _ => (HealthStatus.Healthy, null),
        };

        return Task.FromResult(new HealthCheckResult(status, detail, new Dictionary<string, string>()));
    }
}

/// <summary>Startup step 8's key fetch: every discovery or host-source provider reads once, in
/// parallel, bounded by <see cref="KeyFetcher.Timeout"/>, before the listener opens. A failed read
/// never fails startup (I-I10); a host-source provider with no source registered does (I-I22).</summary>
internal sealed class KeyDiscoveryStartup(IReadOnlyList<KeySetFeed> feeds) : IHostedLifecycleService
{
    public Task StartingAsync(CancellationToken cancellationToken)
    {
        foreach (var feed in feeds)
        {
            feed.Resolve();
        }

        return Task.WhenAll(feeds.Select(feed => feed.RefreshAsync(cancellationToken)));
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

/// <summary>The host's refreshing providers' feeds, one per provider.</summary>
internal sealed class KeySetFeeds(IReadOnlyList<KeySetFeed> feeds)
{
    internal IReadOnlyList<KeySetFeed> All => feeds;

    internal KeySetFeed For(BearerSettings settings) => feeds.Single(feed => ReferenceEquals(feed.Settings, settings));
}
