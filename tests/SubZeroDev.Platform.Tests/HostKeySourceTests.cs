using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.Identity;

namespace SubZeroDev.Platform.Tests;

/// <summary>Issuer K1: a bearer provider configured with <c>KeySource: Host</c> takes its keys from
/// an <see cref="IBearerKeySource"/> registered in the host, on the discovery schedule and with
/// discovery's failure rules, and never over the network (I-I22).</summary>
public sealed class HostKeySourceTests
{
    private const string Section = "Platform:Identity:Bearer:corp";

    private static readonly RSA Rsa = ConfiguredBearerTests.Rsa;

    // K1.1 --------------------------------------------------------------------------------------

    /// <summary>K1.1 — a token signed by a key in the source's set verifies; one signed by any
    /// other key is refused.</summary>
    [Fact]
    public async Task K1_1_A_host_source_provider_accepts_its_keys_and_refuses_others()
    {
        using var other = RSA.Create(2048);
        var source = new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));

        var (app, client) = await StartAsync(source);
        try
        {
            using var accepted = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(Rsa, "key-1")));
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);

            using var refused = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(other, "key-1")));
            Assert.Equal(HttpStatusCode.Unauthorized, refused.StatusCode);
            Assert.Contains(
                nameof(AuthenticationError.CredentialRejected),
                await refused.Content.ReadAsStringAsync(),
                StringComparison.Ordinal);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    /// <summary>K1.1 — the source is matched to its provider by name, without regard to case, and
    /// a source for another provider is ignored.</summary>
    [Fact]
    public async Task K1_1_The_source_is_matched_by_provider_name_ignoring_case()
    {
        var source = new FakeSource("CORP", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));
        var unrelated = new FakeSource("elsewhere", ConfiguredBearerTests.PublicJwks(Rsa, "key-x"));

        var (app, client) = await StartAsync(source, unrelated);
        try
        {
            using var accepted = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(Rsa, "key-1")));
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
            Assert.Equal(0, unrelated.Reads);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    // K1.2 --------------------------------------------------------------------------------------

    /// <summary>K1.2 — the first set is read before the listener opens: readiness is Healthy at the
    /// first request, with no refresh having run, and the provider registers one leaseless refresh
    /// work item at its interval.</summary>
    [Fact]
    public async Task K1_2_The_first_set_is_read_before_the_listener_opens()
    {
        var source = new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));
        var settings = HostKeyed();
        settings[$"{Section}:KeyRefreshInterval"] = "00:02:00";

        var (app, _) = await StartAsync([source], settings);
        try
        {
            Assert.Equal(1, source.Reads);

            var check = app.Services.GetServices<IHealthCheck>()
                .Single(c => c.Name.Value == "platform.identity.key-set:corp");
            Assert.Equal(HealthStatus.Healthy, (await check.CheckAsync(default)).Status);

            var work = app.Services.GetServices<IBackgroundWork>()
                .Single(w => w.Name.Value == "platform.identity.key-refresh:corp");
            Assert.Equal(TimeSpan.FromMinutes(2), work.Interval);
            Assert.Equal(HostRoles.Both, work.Roles);
            Assert.False(work.RequiresLease);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    // K1.3 --------------------------------------------------------------------------------------

    /// <summary>K1.3 — a key added to the source is accepted after the next refresh, and a key
    /// removed from it is refused after it, with no restart.</summary>
    [Fact]
    public async Task K1_3_Added_and_removed_keys_take_effect_on_the_next_refresh()
    {
        using var second = RSA.Create(2048);
        var source = new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));

        var (app, client) = await StartAsync(source);
        try
        {
            var work = app.Services.GetServices<IBackgroundWork>()
                .Single(w => w.Name.Value == "platform.identity.key-refresh:corp");

            using (var before = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(second, "key-2"))))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, before.StatusCode);
            }

            source.Serve(ConfiguredBearerTests.PublicJwks(second, "key-2"));
            await work.TickAsync(CancellationToken.None);

            using var added = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(second, "key-2")));
            Assert.Equal(HttpStatusCode.OK, added.StatusCode);

            using var removed = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(Rsa, "key-1")));
            Assert.Equal(HttpStatusCode.Unauthorized, removed.StatusCode);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    // K1.4 --------------------------------------------------------------------------------------

    public static TheoryData<string, string, string, string> SettingsDefects => new()
    {
        { "KeySource with SigningKeys", "SigningKeys", "KEYS", nameof(ConfigurationError.InconsistentSettings) },
        { "KeySource with Discovery", "Discovery", "https://issuer.test/.well-known/openid-configuration", nameof(ConfigurationError.InconsistentSettings) },
        { "an unknown KeySource", "KeySource", "Network", nameof(ConfigurationError.InvalidSetting) },
        { "a KeySource differing in case", "KeySource", "host", nameof(ConfigurationError.InvalidSetting) },
        { "a KeySource section", "KeySource:Value", "Host", nameof(ConfigurationError.InvalidSetting) },
    };

    /// <summary>K1.4 — <c>KeySource</c> beside <c>SigningKeys</c> or <c>Discovery</c>, or with any
    /// value but <c>Host</c>, fails composition as <c>HostStartupError.Configuration</c> naming
    /// the full key.</summary>
    [Theory]
    [MemberData(nameof(SettingsDefects))]
    public void K1_4_A_settings_defect_fails_composition_naming_the_key(
        string defect, string key, string value, string code)
    {
        _ = defect;
        var settings = HostKeyed();
        if (key.StartsWith("KeySource", StringComparison.Ordinal))
        {
            settings.Remove($"{Section}:KeySource");
        }

        settings[$"{Section}:{key}"] = value == "KEYS" ? ConfiguredBearerTests.Jwks : value;

        var exception = Assert.Throws<PlatformStartupException>(() => Register(settings));

        var error = Assert.IsType<HostStartupError>(exception.Error);
        Assert.Equal(nameof(HostStartupError.Configuration), error.Code);
        var inner = Assert.IsType<ConfigurationError>(error.Inner);
        Assert.Equal(code, inner.Code);
        Assert.Contains($"{Section}:KeySource", inner.Detail, StringComparison.Ordinal);
    }

    /// <summary>K1.4 — <c>KeyRefreshInterval</c> applies to a host source as it does to discovery,
    /// and a provider with no way to find keys names all three settings.</summary>
    [Fact]
    public void K1_4_KeyRefreshInterval_binds_and_a_keyless_provider_names_KeySource()
    {
        var settings = HostKeyed();
        settings[$"{Section}:KeyRefreshInterval"] = "00:01:00";
        var read = ConfiguredBearerTests.ReadSettings(settings);
        Assert.True(read.HostKeys);
        Assert.Null(read.Discovery);
        Assert.Null(read.SigningKeys);
        Assert.Equal(TimeSpan.FromMinutes(1), read.KeyRefreshInterval);

        settings.Remove($"{Section}:KeySource");
        settings.Remove($"{Section}:KeyRefreshInterval");
        var exception = Assert.Throws<PlatformStartupException>(() => Register(settings));
        var inner = Assert.IsType<ConfigurationError>(Assert.IsType<HostStartupError>(exception.Error).Inner);
        Assert.Equal(nameof(ConfigurationError.MissingRequiredSetting), inner.Code);
        Assert.Contains($"{Section}:KeySource", inner.Detail, StringComparison.Ordinal);
    }

    /// <summary>K1.4 — no source registered under the provider's name, or two, stops the host before
    /// it listens, as a configuration error naming the provider's <c>KeySource</c>.</summary>
    [Theory]
    [InlineData(0)]
    [InlineData(2)]
    public async Task K1_4_A_provider_without_exactly_one_source_fails_start_up(int sources)
    {
        var registered = Enumerable.Range(0, sources)
            .Select(_ => new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1")))
            .Append(new FakeSource("elsewhere", ConfiguredBearerTests.PublicJwks(Rsa, "key-1")))
            .ToArray();

        var exception = await Assert.ThrowsAsync<PlatformStartupException>(async () =>
        {
            var (app, _) = await StartAsync(registered, HostKeyed());
            await app.DisposeAsync();
        });

        var error = Assert.IsType<HostStartupError>(exception.Error);
        Assert.Equal(nameof(HostStartupError.Configuration), error.Code);
        var inner = Assert.IsType<ConfigurationError>(error.Inner);
        Assert.Equal(nameof(ConfigurationError.InvalidSetting), inner.Code);
        Assert.Contains($"{Section}:KeySource", inner.Detail, StringComparison.Ordinal);
    }

    // K1.5 --------------------------------------------------------------------------------------

    public static TheoryData<string> Failures => ["throws", "not json", "private key", "empty set", "hangs"];

    /// <summary>K1.5 — a source that throws, hangs past the bound, or returns a document that is not
    /// a public-key JWKS keeps the last good set in use and reports Degraded; with no good set yet it
    /// reports Unhealthy, exactly as a failed discovery fetch does.</summary>
    [Theory]
    [MemberData(nameof(Failures))]
    public async Task K1_5_A_failed_read_keeps_the_last_good_set_and_reports_Degraded(string failure)
    {
        using var other = RSA.Create(2048);
        var source = new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));
        var cache = new KeySetCache();
        var check = new KeySetHealthCheck("corp", cache);
        var timeout = TimeSpan.FromMilliseconds(200);

        source.Fail(failure, other);
        await HostKeyReader.RefreshAsync(source, cache, CancellationToken.None, timeout);
        Assert.Null(cache.Current);
        Assert.Equal(HealthStatus.Unhealthy, (await check.CheckAsync(default)).Status);

        source.Serve(ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));
        await HostKeyReader.RefreshAsync(source, cache, CancellationToken.None, timeout);
        var good = cache.Current;
        Assert.Equal(HealthStatus.Healthy, (await check.CheckAsync(default)).Status);

        source.Fail(failure, other);
        await HostKeyReader.RefreshAsync(source, cache, CancellationToken.None, timeout);

        Assert.Same(good, cache.Current);
        Assert.Equal(HealthStatus.Degraded, (await check.CheckAsync(default)).Status);
        Assert.True((await new ConfiguredBearerAuthenticationProvider(
            ConfiguredBearerTests.ReadSettings(HostKeyed()), cache: cache).AuthenticateAsync(
                ConfiguredBearerTests.Request(ConfiguredBearerTests.Mint(Rsa, "key-1")), default)).IsSuccess);
    }

    /// <summary>K1.5 — a failed first read never fails start-up: the host starts and refuses
    /// credentials it claims with <c>KeyMaterialUnavailable</c>.</summary>
    [Fact]
    public async Task K1_5_A_failed_first_read_starts_the_host_with_no_keys()
    {
        var source = new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));
        source.Fail("throws", Rsa);

        var (app, client) = await StartAsync(source);
        try
        {
            using var response = await client.SendAsync(Authorized(ConfiguredBearerTests.Mint(Rsa, "key-1")));
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
            Assert.Contains(
                nameof(AuthenticationError.KeyMaterialUnavailable),
                await response.Content.ReadAsStringAsync(),
                StringComparison.Ordinal);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    /// <summary>I-I22 — a host-source provider never fetches over the network: the discovery
    /// transport is never asked for a connection, at start-up or on refresh.</summary>
    [Fact]
    public async Task I_I22_A_host_source_provider_never_opens_a_connection()
    {
        var connections = 0;
        var transport = new DiscoveryTransport(() =>
        {
            Interlocked.Increment(ref connections);
            throw new InvalidOperationException("a host-source provider must not connect");
        });
        var source = new FakeSource("corp", ConfiguredBearerTests.PublicJwks(Rsa, "key-1"));

        var (app, _) = await StartAsync([source], HostKeyed(), transport);
        try
        {
            await app.Services.GetServices<IBackgroundWork>()
                .Single(w => w.Name.Value == "platform.identity.key-refresh:corp")
                .TickAsync(CancellationToken.None);

            Assert.Equal(2, source.Reads);
            Assert.Equal(0, connections);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    // helpers -----------------------------------------------------------------------------------

    private static Dictionary<string, string?> HostKeyed() => new()
    {
        [$"{Section}:Issuer"] = ConfiguredBearerTests.Issuer,
        [$"{Section}:KeySource"] = "Host",
        [$"{Section}:Audiences:0"] = ConfiguredBearerTests.Audience,
    };

    private static HttpRequestMessage Authorized(string token)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, "/");
        request.Headers.Add("Authorization", $"Bearer {token}");
        return request;
    }

    private static ServiceCollection Register(IDictionary<string, string?> settings)
    {
        var services = new ServiceCollection();
        services.AddSingleton(ConfiguredBearerTests.Configure(settings));
        new IdentityModule().Register(services);
        return services;
    }

    private static Task<(WebApplication App, HttpClient Client)> StartAsync(params FakeSource[] sources) =>
        StartAsync(sources, HostKeyed());

    private static Task<(WebApplication App, HttpClient Client)> StartAsync(
        FakeSource[] sources, Dictionary<string, string?> settings, DiscoveryTransport? transport = null) =>
        WebHostUnderTest.StartAsync(
            services => services.AddSingleton<IPlatformModule>(new IdentityModule()),
            settings,
            composeOperatedDefaults: false,
            postCompose: services =>
            {
                services.AddSingleton<IAuditSink>(new RecordingAuditSink("test-durable", isDurable: true));
                foreach (var source in sources)
                {
                    services.AddSingleton<IBearerKeySource>(source);
                }

                if (transport is not null)
                {
                    services.AddSingleton(transport);
                }
            });

    /// <summary>A host key source whose document a test sets, counting every read.</summary>
    private sealed class FakeSource(string provider, string document) : IBearerKeySource
    {
        private Func<CancellationToken, ValueTask<string>> _read = _ => ValueTask.FromResult(document);
        private int _reads;

        public string Provider => provider;

        internal int Reads => Volatile.Read(ref _reads);

        public ValueTask<string> GetKeySetAsync(CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref _reads);
            return _read(cancellationToken);
        }

        internal void Serve(string jwks) => _read = _ => ValueTask.FromResult(jwks);

        internal void Fail(string failure, AsymmetricAlgorithm key) => _read = failure switch
        {
            "throws" => _ => throw new InvalidOperationException("the issuer's store is unavailable"),
            "not json" => _ => ValueTask.FromResult("<html>not a key set</html>"),
            "private key" => _ => ValueTask.FromResult(FullPrivateJwks((RSA)key, "key-1")),
            "empty set" => _ => ValueTask.FromResult("""{"keys":[]}"""),
            // Ignores its token, so only the reader's own bound can abandon it.
            "hangs" => _ => new ValueTask<string>(Task.Delay(Timeout.Infinite, CancellationToken.None).ContinueWith(_ => "", TaskScheduler.Default)),
            _ => throw new ArgumentOutOfRangeException(nameof(failure)),
        };

        /// <summary>An RSA key set carrying every private member, as a careless issuer would
        /// publish its signing key.</summary>
        private static string FullPrivateJwks(RSA key, string kid)
        {
            var jwk = JsonWebKeyConverter.ConvertFromRSASecurityKey(
                new RsaSecurityKey(key.ExportParameters(includePrivateParameters: true)) { KeyId = kid });
            var member = JsonSerializer.Serialize(new
            {
                kty = jwk.Kty, kid = jwk.Kid, n = jwk.N, e = jwk.E,
                d = jwk.D, p = jwk.P, q = jwk.Q, dp = jwk.DP, dq = jwk.DQ, qi = jwk.QI,
            });
            return $$"""{"keys":[{{member}}]}""";
        }
    }
}
