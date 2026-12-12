using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.Platform.Issuer;

namespace SubZeroDev.Platform.Tests;

/// <summary>Issuer K2: a password account signs in through code + PKCE and reaches a protected route.</summary>
public sealed class IssuerTests
{
    private const string Password = "Correct-Horse-9-battery";

    // K2.1 --------------------------------------------------------------------------------------

    /// <summary>K2.1 — enrolled by <c>EnrolAsync</c>, the account sets its password through the link,
    /// signs in through code + PKCE S256, and its access token reaches the protected route.</summary>
    [Fact]
    public async Task K2_1_an_enrolled_account_signs_in_with_PKCE_and_its_token_reaches_the_protected_route()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);

        EnrolmentLink link;
        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            link = await administration.EnrolAsync("alice", CancellationToken.None);
            var before = Assert.Single(await administration.ListAsync(CancellationToken.None));
            Assert.Equal(("alice", false), (before.Name, before.Enrolled));
        }

        Assert.StartsWith(directory.Issuer.AbsoluteUri + "account/enrol?ticket=", link.Link.AbsoluteUri, StringComparison.Ordinal);
        using (var enrolled = await host.EnrolAsync(link.Link, Password))
        {
            Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
        }

        var tokens = await host.SignInAsync("alice", Password);
        var accessToken = tokens.GetProperty("access_token").GetString()!;

        using var request = new HttpRequestMessage(HttpMethod.Get, IssuerHost.ProtectedPath);
        request.Headers.Authorization = new("Bearer", accessToken);
        using var response = await host.Client.SendAsync(request);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        await using var after = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None);
        var account = Assert.Single(await after.ListAsync(CancellationToken.None));
        Assert.True(account.Enrolled);
        Assert.Equal(account.Subject, await response.Content.ReadAsStringAsync());
    }

    // K2.2 --------------------------------------------------------------------------------------

    /// <summary>K2.2 — the route refuses a token for another audience and a request with none.</summary>
    [Fact]
    public async Task K2_2_the_route_refuses_a_token_for_another_audience_and_a_request_without_one()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        var signing = host.App.Services.GetRequiredService<IssuerKeyStore>().SigningCertificate;
        using var key = signing.GetRSAPrivateKey()!;

        string Token(string audience) => ConfiguredBearerTests.Mint(
            key, signing.Thumbprint, directory.Issuer.AbsoluteUri, audience, subject: "alice");

        // The control: the issuer's own key, issuer and audience are accepted, so the refusal below
        // is the audience's alone.
        Assert.Equal(HttpStatusCode.OK, await host.ProtectedAsync(Token(IssuerHost.Audience)));
        Assert.Equal(HttpStatusCode.Unauthorized, await host.ProtectedAsync(Token("another-api")));
        Assert.Equal(HttpStatusCode.Unauthorized, await host.ProtectedAsync(token: null));
    }

    /// <summary>K2.2 — an authorize request without PKCE, with plain PKCE, from an unregistered
    /// client or to an unregistered redirect URI is refused (I-K8).</summary>
    [Fact]
    public async Task K2_2_an_authorize_request_without_PKCE_or_from_an_unregistered_client_or_redirect_is_refused()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        var challenge = IssuerHost.Base64Url(SHA256.HashData(RandomNumberGenerator.GetBytes(32)));

        // The control: a well-formed request goes on to the sign-in page.
        using (var control = await host.Client.GetAsync(IssuerHost.AuthorizeUri(challenge)))
        {
            Assert.Equal(HttpStatusCode.Redirect, control.StatusCode);
            Assert.Equal("/account/sign-in", host.Resolve(control.Headers.Location!).AbsolutePath);
        }

        await AssertRefusedAsync(IssuerHost.AuthorizeUri(challenge: null), toClient: true);
        await AssertRefusedAsync(IssuerHost.AuthorizeUri(challenge, method: "plain"), toClient: true);
        await AssertRefusedAsync(IssuerHost.AuthorizeUri(challenge, clientId: "stranger"), toClient: false);
        await AssertRefusedAsync(IssuerHost.AuthorizeUri(challenge, redirectUri: "https://app.test/elsewhere"), toClient: false);

        async Task AssertRefusedAsync(string uri, bool toClient)
        {
            using var response = await host.Client.GetAsync(uri);
            if (response.StatusCode == HttpStatusCode.Redirect)
            {
                // Only a registered client at its registered redirect hears of the error there.
                Assert.True(toClient, $"{uri} redirected to {response.Headers.Location}");
                var location = response.Headers.Location!;
                Assert.StartsWith(IssuerHost.RedirectUri, location.AbsoluteUri, StringComparison.Ordinal);
                Assert.Contains("error=", location.Query, StringComparison.Ordinal);
                Assert.DoesNotContain("code=", location.Query, StringComparison.Ordinal);
            }
            else
            {
                Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            }
        }
    }

    // K2.3 --------------------------------------------------------------------------------------

    /// <summary>K2.3 — the access token is a JWS lasting 5 minutes, with the configured issuer and
    /// audience, and <c>sub</c> and <c>name</c> as its only claims beyond the protocol's (I-K4, I-K7).</summary>
    [Fact]
    public async Task K2_3_the_access_token_is_a_five_minute_JWS_carrying_sub_and_name_and_no_other_own_claim()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");

        var tokens = await host.SignInAsync("alice", Password);
        var accessToken = tokens.GetProperty("access_token").GetString()!;

        var parts = accessToken.Split('.');
        Assert.Equal(3, parts.Length); // a JWE has five
        using var header = JsonDocument.Parse(System.Buffers.Text.Base64Url.DecodeFromChars(parts[0]));
        Assert.Equal("RS256", header.RootElement.GetProperty("alg").GetString());
        Assert.False(header.RootElement.TryGetProperty("enc", out _));

        using var payload = JsonDocument.Parse(System.Buffers.Text.Base64Url.DecodeFromChars(parts[1]));
        var claims = payload.RootElement;
        Assert.Equal(directory.Issuer.AbsoluteUri, claims.GetProperty("iss").GetString());
        Assert.Equal(IssuerHost.Audience, Audiences(claims.GetProperty("aud")).Single());
        Assert.Equal("alice", claims.GetProperty("name").GetString());
        Assert.False(string.IsNullOrEmpty(claims.GetProperty("sub").GetString()));
        Assert.Equal(300, claims.GetProperty("exp").GetInt64() - claims.GetProperty("iat").GetInt64());

        var own = claims.EnumerateObject()
            .Select(claim => claim.Name)
            .Where(name => !ProtocolClaims.Contains(name) && !name.StartsWith("oi_", StringComparison.Ordinal))
            .Order(StringComparer.Ordinal);
        Assert.Equal(["name", "sub"], own);
    }

    // K2.4 --------------------------------------------------------------------------------------

    /// <summary>K2.4 — a host without the issuer, its provider fed the same key set, answers the
    /// same requests the same way, and composing the issuer sets no default scheme (I-K9).</summary>
    [Fact]
    public async Task K2_4_the_route_behaves_the_same_without_the_issuer_and_no_default_scheme_is_set()
    {
        using var directory = new IssuerDirectory();
        string keySet;
        string accessToken;
        string wrongAudience;
        HttpStatusCode[] withIssuer;

        await using (var host = await IssuerHost.StartAsync(directory))
        {
            await EnrolAsync(directory, host, "alice");
            accessToken = (await host.SignInAsync("alice", Password)).GetProperty("access_token").GetString()!;

            var signing = host.App.Services.GetRequiredService<IssuerKeyStore>().SigningCertificate;
            using var key = signing.GetRSAPrivateKey()!;
            wrongAudience = ConfiguredBearerTests.Mint(key, signing.Thumbprint, directory.Issuer.AbsoluteUri, "another-api");

            keySet = await host.Client.GetStringAsync("/.well-known/jwks");
            withIssuer = await ProbeAsync(host);
            await AssertNoDefaultSchemeAsync(host.App.Services);
        }

        // The same port and issuer URI, without the issuer: the provider's keys come from a fixed
        // source holding the key set the issuer published.
        await using var plain = await IssuerHost.StartAsync(directory, composeIssuer: false, keySet: keySet);
        Assert.Equal([HttpStatusCode.OK, HttpStatusCode.Unauthorized, HttpStatusCode.Unauthorized], withIssuer);
        Assert.Equal(withIssuer, await ProbeAsync(plain));
        await AssertNoDefaultSchemeAsync(plain.App.Services);

        async Task<HttpStatusCode[]> ProbeAsync(IssuerHost host) =>
        [
            await host.ProtectedAsync(accessToken),
            await host.ProtectedAsync(wrongAudience),
            await host.ProtectedAsync(token: null),
        ];
    }

    // K2.5 --------------------------------------------------------------------------------------

    /// <summary>K2.5 — the signing key survives a restart, and what the database holds of it is a
    /// Data Protection payload, not a key.</summary>
    [Fact]
    public async Task K2_5_the_signing_key_survives_a_restart_and_is_stored_as_a_Data_Protection_payload()
    {
        using var directory = new IssuerDirectory();
        string first;
        await using (var host = await IssuerHost.StartAsync(directory))
        {
            first = await KeyIdAsync(host);
        }

        await using (var host = await IssuerHost.StartAsync(directory))
        {
            Assert.Equal(first, await KeyIdAsync(host));
        }

        var options = new DbContextOptionsBuilder<IssuerDbContext>();
        IssuerDbContext.Configure(options, Path.Combine(directory.Path, "issuer.db"));
        await using var database = new IssuerDbContext(options.Options);
        var stored = await database.IssuerKeys.AsNoTracking().ToListAsync();

        var signing = Assert.Single(stored, key => key.Use == "sig");
        Assert.Equal(first, signing.Id);
        Assert.All(stored, key =>
        {
            // Data Protection's magic header, and nothing a certificate loader can read.
            Assert.Equal([0x09, 0xF0, 0xC9, 0xF0], key.ProtectedKey[..4]);
            Assert.ThrowsAny<CryptographicException>(() => X509CertificateLoader.LoadPkcs12(key.ProtectedKey, password: null));
        });

        static async Task<string> KeyIdAsync(IssuerHost host)
        {
            using var document = JsonDocument.Parse(await host.Client.GetStringAsync("/.well-known/jwks"));
            var key = Assert.Single(document.RootElement.GetProperty("keys").EnumerateArray());
            return key.GetProperty("kid").GetString()!;
        }
    }

    // K2.6 --------------------------------------------------------------------------------------

    /// <summary>K2.6 — a link is refused once used, once 15 minutes have passed, and once another
    /// ticket replaces it, and every refusal is the same page (I-K3).</summary>
    [Fact]
    public async Task K2_6_a_link_is_refused_after_use_after_fifteen_minutes_and_after_replacement_with_one_page()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        var refusals = new List<string>();

        // Used.
        EnrolmentLink used;
        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            used = await administration.EnrolAsync("used", CancellationToken.None);
        }

        using (var enrolled = await host.EnrolAsync(used.Link, Password))
        {
            Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
        }

        refusals.Add(await RefusedAsync(used.Link));

        // Expired: issued sixteen minutes ago by the administrator's clock.
        var past = new FixedTime(DateTimeOffset.UtcNow.AddMinutes(-16));
        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, past, CancellationToken.None))
        {
            var expired = await administration.EnrolAsync("expired", CancellationToken.None);
            Assert.Equal(TimeSpan.FromMinutes(15), expired.Expires - past.GetUtcNow());
            refusals.Add(await RefusedAsync(expired.Link));
        }

        // Replaced: the first link stops working when the second is issued; the second works.
        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            var first = await administration.EnrolAsync("replaced", CancellationToken.None);
            var second = await administration.ReissueAsync("replaced", CancellationToken.None);
            refusals.Add(await RefusedAsync(first.Link));

            using var enrolled = await host.EnrolAsync(second.Link, Password);
            Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
        }

        // A link that never existed reads the same as all three.
        refusals.Add(await RefusedAsync(new Uri(directory.Issuer, "account/enrol?ticket=never-issued")));
        Assert.Single(refusals.Distinct(StringComparer.Ordinal));
        Assert.Contains(WebUtility.HtmlEncode("This link is no longer valid"), refusals[0], StringComparison.Ordinal);

        async Task<string> RefusedAsync(Uri link)
        {
            using var response = await host.Client.GetAsync(link);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            return await response.Content.ReadAsStringAsync();
        }
    }

    // K2.7 --------------------------------------------------------------------------------------

    /// <summary>K2.7 — the issuer package's public surface names no OpenIddict, ASP.NET Core
    /// Identity, EF Core or QRCoder type (I-K1).</summary>
    [Fact]
    public void K2_7_the_issuer_public_surface_names_no_OpenIddict_Identity_EF_Core_or_QRCoder_type()
    {
        var map = SdkTypeSurfaceGuard.Resolve([typeof(IssuerAdministration).Assembly]);

        string[] prefixes = ["OpenIddict", "Microsoft.AspNetCore.Identity", "Microsoft.EntityFrameworkCore", "QRCoder"];
        var violations = prefixes.SelectMany(prefix => SdkTypeSurfaceGuard.Violations(map, prefix)).ToList();

        Assert.Empty(violations);
        Assert.Contains(typeof(IssuerAdministration).FullName!, map.Keys);
    }

    /// <summary>The guard K2.7 uses sees a forbidden type when one is exposed.</summary>
    [Fact]
    public void K2_7_the_surface_check_sees_an_exposed_EF_Core_type()
    {
        var map = new Dictionary<string, IReadOnlySet<string>>(StringComparer.Ordinal)
        {
            ["Fixture.Exposed"] = new HashSet<string>(StringComparer.Ordinal) { typeof(DbContext).FullName! },
        };

        Assert.Equal(
            ["Fixture.Exposed -> Microsoft.EntityFrameworkCore.DbContext"],
            SdkTypeSurfaceGuard.Violations(map, "Microsoft.EntityFrameworkCore"));
    }

    /// <summary>The migrations describe the model the code builds: none is missing.</summary>
    [Fact]
    public void K2_the_issuer_migrations_match_the_model()
    {
        var options = new DbContextOptionsBuilder<IssuerDbContext>();
        IssuerDbContext.Configure(options, Path.Combine(Path.GetTempPath(), $"issuer-model-{Guid.NewGuid():N}.db"));
        using var database = new IssuerDbContext(options.Options);

        Assert.False(database.Database.HasPendingModelChanges());
    }

    private static readonly HashSet<string> ProtocolClaims = new(StringComparer.Ordinal)
    {
        "iss", "aud", "exp", "nbf", "iat", "jti", "client_id", "azp", "scope",
    };

    private static IEnumerable<string?> Audiences(JsonElement audience) =>
        audience.ValueKind == JsonValueKind.Array
            ? audience.EnumerateArray().Select(value => value.GetString())
            : [audience.GetString()];

    private static async Task EnrolAsync(IssuerDirectory directory, IssuerHost host, string name)
    {
        await using var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None);
        var link = await administration.EnrolAsync(name, CancellationToken.None);
        using var enrolled = await host.EnrolAsync(link.Link, Password);
        Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
    }

    private static async Task AssertNoDefaultSchemeAsync(IServiceProvider services)
    {
        if (services.GetService<IAuthenticationSchemeProvider>() is not { } schemes)
        {
            return; // no authentication services at all: nothing can be a default
        }

        Assert.Null(await schemes.GetDefaultAuthenticateSchemeAsync());
        Assert.Null(await schemes.GetDefaultChallengeSchemeAsync());
        Assert.Null(await schemes.GetDefaultForbidSchemeAsync());
        Assert.Null(await schemes.GetDefaultSignInSchemeAsync());
        Assert.Null(await schemes.GetDefaultSignOutSchemeAsync());
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }
}
