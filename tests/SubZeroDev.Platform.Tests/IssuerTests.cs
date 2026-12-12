using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Identity;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.Issuer;

namespace SubZeroDev.Platform.Tests;

/// <summary>Issuer K2 to K6: an account signs in through code + PKCE with its password and a code
/// from its authenticator, and reaches a protected route; its refresh tokens and session last 8 hours
/// from sign-in, and a reset ends them; the signing key rotates without a token failing; a passphrase backup restores onto another key ring.</summary>
public sealed class IssuerTests
{
    private const string Password = "Correct-Horse-9-battery";
    private const string NewPassword = "Second-Horse-7-stapler";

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
            var second = await administration.ResetAsync("replaced", CancellationToken.None);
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

    // K3.1 --------------------------------------------------------------------------------------

    /// <summary>K3.1 — enrolment is not complete until a code from the new authenticator verifies: a
    /// password with no code or a wrong one sets nothing, and the link still works until it expires.</summary>
    [Fact]
    public async Task K3_1_enrolment_completes_only_when_a_code_from_the_new_authenticator_verifies()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        EnrolmentLink link;
        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            link = await administration.EnrolAsync("alice", CancellationToken.None);
        }

        // The page offers the key as a QR code and as text, and a field for the code.
        using (var page = await host.Client.GetAsync(link.Link))
        {
            var html = await page.Content.ReadAsStringAsync();
            Assert.Matches("^[A-Z2-7]{32}$", IssuerHost.AuthenticatorKey(html));
            Assert.Contains("<img id=\"authenticator-qr\" alt=\"QR code of the authenticator key\" src=\"data:image/svg+xml;base64,", html, StringComparison.Ordinal);
            Assert.Contains("autocomplete=\"one-time-code\"", html, StringComparison.Ordinal);
        }

        foreach (var code in new[] { string.Empty, "000000", "12345" })
        {
            using var refused = await host.EnrolAsync(link.Link, Password, code);
            Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
        }

        // A code from another key is as wrong as any.
        using (var stranger = await host.EnrolAsync(link.Link, Password, TestTotp.Code("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", directory.Clock.UtcNow)))
        {
            Assert.Equal(HttpStatusCode.BadRequest, stranger.StatusCode);
        }

        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            Assert.False(Assert.Single(await administration.ListAsync(CancellationToken.None)).Enrolled);
        }

        Assert.Null(await StoredUserAsync(directory, "alice", user => user.PasswordHash));
        Assert.False(await StoredUserAsync(directory, "alice", user => user.TwoFactorEnabled));

        using (var enrolled = await host.EnrolAsync(link.Link, Password))
        {
            Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
        }

        await using var after = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None);
        Assert.True(Assert.Single(await after.ListAsync(CancellationToken.None)).Enrolled);
        Assert.True(await StoredUserAsync(directory, "alice", user => user.TwoFactorEnabled));
    }

    // K3.2 --------------------------------------------------------------------------------------

    /// <summary>K3.2 — sign-in is the password and then a current code: the password alone reaches
    /// the code step, never a session, and an account without a verified authenticator gets no token
    /// either from the page or from a session it already holds (I-K2).</summary>
    [Fact]
    public async Task K3_2_sign_in_requires_the_password_then_a_current_code_and_no_account_without_one_gets_a_token()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");

        // The password moves to the code step and no further: authorize still sends the browser back.
        var (_, fields) = await host.BeginSignInAsync();
        fields["name"] = "alice";
        fields["password"] = Password;
        using (var passwordStep = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(fields)))
        {
            Assert.Equal(HttpStatusCode.OK, passwordStep.StatusCode);
            Assert.Contains("name=\"code\"", await passwordStep.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }

        using (var authorize = await host.Client.GetAsync(IssuerHost.AuthorizeUri(Challenge())))
        {
            Assert.Equal("/account/sign-in", host.Resolve(authorize.Headers.Location!).AbsolutePath);
        }

        // With both, the token reaches the route.
        host.NewBrowser();
        var token = (await host.SignInAsync("alice", Password)).GetProperty("access_token").GetString();
        Assert.Equal(HttpStatusCode.OK, await host.ProtectedAsync(token));

        // An account with a password and no authenticator, made behind the pages' back, cannot sign in.
        await using (var scope = host.App.Services.CreateAsyncScope())
        {
            var users = scope.ServiceProvider.GetRequiredService<UserManager<IssuerUser>>();
            var bare = new IssuerUser { UserName = "bare" };
            Assert.True((await users.CreateAsync(bare, Password)).Succeeded);
        }

        host.NewBrowser();
        (_, fields) = await host.BeginSignInAsync();
        fields["name"] = "bare";
        fields["password"] = Password;
        using (var bareStep = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(fields)))
        {
            Assert.Equal(HttpStatusCode.BadRequest, bareStep.StatusCode);
            Assert.Contains("Sign-in failed.", await bareStep.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }

        // A session that outlives its account's authenticator reaches no code: authorize sends it back.
        host.NewBrowser();
        _ = await host.SignInAsync("alice", Password);
        await using (var scope = host.App.Services.CreateAsyncScope())
        {
            var users = scope.ServiceProvider.GetRequiredService<UserManager<IssuerUser>>();
            var alice = (await users.FindByNameAsync("alice"))!;
            Assert.True((await users.SetTwoFactorEnabledAsync(alice, false)).Succeeded);
        }

        using var again = await host.Client.GetAsync(IssuerHost.AuthorizeUri(Challenge()));
        Assert.Equal(HttpStatusCode.Redirect, again.StatusCode);
        Assert.Equal("/account/sign-in", host.Resolve(again.Headers.Location!).AbsolutePath);
    }

    // K3.3 --------------------------------------------------------------------------------------

    /// <summary>K3.3 — five failures across the two steps lock the account for 15 minutes, and a
    /// locked account reads exactly as a wrong password does.</summary>
    [Fact]
    public async Task K3_3_five_failures_across_either_step_lock_the_account_with_the_wrong_password_message()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");

        var (_, fields) = await host.BeginSignInAsync();
        var wrongPassword = await PasswordStepAsync(fields, "Wrong-Horse-9-battery");
        Assert.Equal(HttpStatusCode.BadRequest, wrongPassword.Status);
        Assert.Equal(HttpStatusCode.BadRequest, (await PasswordStepAsync(fields, "Wrong-Horse-9-battery")).Status);

        // The right password reaches the code step; three wrong codes make five failures.
        var codeStep = await PasswordStepAsync(fields, Password);
        Assert.Equal(HttpStatusCode.OK, codeStep.Status);
        var codeFields = IssuerHost.HiddenFields(codeStep.Body);
        for (var attempt = 0; attempt < 3; attempt++)
        {
            codeFields["code"] = "000000";
            using var wrongCode = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(codeFields));
            Assert.Equal(HttpStatusCode.BadRequest, wrongCode.StatusCode);
            Assert.Contains("Sign-in failed.", await wrongCode.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }

        await using (var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None))
        {
            var until = Assert.Single(await administration.ListAsync(CancellationToken.None)).LockedOutUntil;
            Assert.NotNull(until);
            Assert.InRange(until.Value - DateTimeOffset.UtcNow, TimeSpan.FromMinutes(14), TimeSpan.FromMinutes(15));
        }

        // Locked: the right password and the right code both fail, with the wrong password's page.
        host.NewBrowser();
        (_, fields) = await host.BeginSignInAsync();
        var locked = await PasswordStepAsync(fields, Password);
        Assert.Equal(wrongPassword.Status, locked.Status);
        Assert.Equal(Message(wrongPassword.Body), Message(locked.Body));
        Assert.DoesNotContain("name=\"code\"", locked.Body, StringComparison.Ordinal);

        async Task<(HttpStatusCode Status, string Body)> PasswordStepAsync(Dictionary<string, string> page, string password)
        {
            var form = new Dictionary<string, string>(page, StringComparer.Ordinal) { ["name"] = "alice", ["password"] = password };
            using var response = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(form));
            return (response.StatusCode, await response.Content.ReadAsStringAsync());
        }

        // The page less its hidden values (antiforgery token, return URL), which differ per request.
        static string Message(string body) =>
            System.Text.RegularExpressions.Regex.Replace(body, "<input type=\"hidden\" name=\"([^\"]+)\" value=\"[^\"]*\">", "$1");
    }

    // K3.4 --------------------------------------------------------------------------------------

    /// <summary>K3.4 — a code accepted once is refused in its time step, whether it was accepted at
    /// enrolment or at sign-in; the next step's code works.</summary>
    [Fact]
    public async Task K3_4_a_code_already_accepted_in_its_time_step_is_refused()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");

        // The enrolment code, again, at once.
        Assert.Equal(HttpStatusCode.BadRequest, await CodeStepAsync(directory.CurrentCode("alice")));

        // A sign-in code, again, in its step.
        var code = directory.NextCode("alice");
        Assert.Equal(HttpStatusCode.Redirect, await CodeStepAsync(code));
        Assert.Equal(HttpStatusCode.BadRequest, await CodeStepAsync(code));

        Assert.Equal(HttpStatusCode.Redirect, await CodeStepAsync(directory.NextCode("alice")));

        async Task<HttpStatusCode> CodeStepAsync(string value)
        {
            host.NewBrowser();
            var (_, fields) = await host.BeginSignInAsync();
            fields["name"] = "alice";
            fields["password"] = Password;
            using var passwordStep = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(fields));
            Assert.Equal(HttpStatusCode.OK, passwordStep.StatusCode);
            var codeFields = IssuerHost.HiddenFields(await passwordStep.Content.ReadAsStringAsync());
            codeFields["code"] = value;
            using var response = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(codeFields));
            return response.StatusCode;
        }
    }

    // K3.5 --------------------------------------------------------------------------------------

    /// <summary>K3.5 — what the database holds of the authenticator key is a Data Protection payload,
    /// not the key.</summary>
    [Fact]
    public async Task K3_5_the_authenticator_key_is_stored_as_a_Data_Protection_payload()
    {
        using var directory = new IssuerDirectory();
        await using (var host = await IssuerHost.StartAsync(directory))
        {
            await EnrolAsync(directory, host, "alice");
        }

        var options = new DbContextOptionsBuilder<IssuerDbContext>();
        IssuerDbContext.Configure(options, Path.Combine(directory.Path, "issuer.db"));
        await using var database = new IssuerDbContext(options.Options);
        var stored = await database.Set<IdentityUserToken<string>>().AsNoTracking()
            .SingleAsync(token => token.Name == "AuthenticatorKey");

        var key = directory.AuthenticatorKeys["alice"];
        Assert.DoesNotContain(key, stored.Value!, StringComparison.Ordinal);
        Assert.Equal([0x09, 0xF0, 0xC9, 0xF0], System.Buffers.Text.Base64Url.DecodeFromChars(stored.Value)[..4]);

        // And the account still signs in after a restart: the payload opens with the stored keys.
        await using var restarted = await IssuerHost.StartAsync(directory);
        var token = (await restarted.SignInAsync("alice", Password)).GetProperty("access_token").GetString();
        Assert.Equal(HttpStatusCode.OK, await restarted.ProtectedAsync(token));
    }

    // K4.1 --------------------------------------------------------------------------------------

    /// <summary>K4.1 — a refresh token is an opaque reference, redeemable once; each new one keeps the
    /// chain's expiry, so none is honoured 8 hours after the sign-in, however recently refreshed.</summary>
    [Fact]
    public async Task K4_1_a_refresh_token_works_once_and_the_chain_ends_eight_hours_after_sign_in()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");

        var first = RefreshToken(await host.SignInAsync("alice", Password, IssuerHost.OfflineScope));
        Assert.DoesNotContain(".", first, StringComparison.Ordinal);

        var second = RefreshToken(await RefreshedAsync(host, first));
        Assert.NotEqual(first, second);
        _ = await RefreshedAsync(host, second);
        await AssertRefusedAsync(host, first);

        // A second sign-in, refreshed two minutes before its eighth hour: the new token ends with it.
        host.NewBrowser();
        var chain = RefreshToken(await host.SignInAsync("alice", Password, IssuerHost.OfflineScope));
        directory.Clock.Advance(IssuerSettings.SessionLifetime - TimeSpan.FromMinutes(2));
        var late = RefreshToken(await RefreshedAsync(host, chain));
        directory.Clock.Advance(TimeSpan.FromMinutes(3));
        await AssertRefusedAsync(host, late);
    }

    // K4.2 --------------------------------------------------------------------------------------

    /// <summary>K4.2 — after <c>ResetAsync</c> the account's earlier refresh tokens, its issuer session
    /// and its earlier links are refused, and the new link sets a password and an authenticator again.</summary>
    [Fact]
    public async Task K4_2_a_reset_refuses_earlier_tokens_sessions_and_links_and_its_link_enrols_again()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");
        var refresh = RefreshToken(await host.SignInAsync("alice", Password, IssuerHost.OfflineScope));
        Assert.True(await host.SessionAuthorizesAsync());
        var formerKey = directory.AuthenticatorKeys["alice"];

        await using var administration = await IssuerAdministration.OpenAsync(directory.Location, CancellationToken.None);
        var earlier = await administration.ResetAsync("alice", CancellationToken.None);
        var link = await administration.ResetAsync("alice", CancellationToken.None);

        Assert.False(Assert.Single(await administration.ListAsync(CancellationToken.None)).Enrolled);
        Assert.False(await host.SessionAuthorizesAsync());
        await AssertRefusedAsync(host, refresh);
        using (var refused = await host.Client.GetAsync(earlier.Link))
        {
            Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
        }

        await Assert.ThrowsAsync<IssuerAdministrationException>(() => administration.ResetAsync("nobody", CancellationToken.None));

        using (var enrolled = await host.EnrolAsync(link.Link, NewPassword))
        {
            Assert.Equal(HttpStatusCode.OK, enrolled.StatusCode);
        }

        Assert.NotEqual(formerKey, directory.AuthenticatorKeys["alice"]);
        Assert.True(Assert.Single(await administration.ListAsync(CancellationToken.None)).Enrolled);

        // Re-enrolled, the account's earlier session and refresh token stay refused, and so does its
        // former password; the new password and authenticator sign in.
        Assert.False(await host.SessionAuthorizesAsync());
        await AssertRefusedAsync(host, refresh);

        var (_, fields) = await host.BeginSignInAsync();
        fields["name"] = "alice";
        fields["password"] = Password;
        using (var former = await host.Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(fields)))
        {
            Assert.Equal(HttpStatusCode.BadRequest, former.StatusCode);
        }

        var token = (await host.SignInAsync("alice", NewPassword)).GetProperty("access_token").GetString();
        Assert.Equal(HttpStatusCode.OK, await host.ProtectedAsync(token));
    }

    // K4.3 --------------------------------------------------------------------------------------

    /// <summary>K4.3 — <c>/connect/revoke</c> makes a refresh token unusable, and
    /// <c>/connect/endsession</c> ends the issuer session.</summary>
    [Fact]
    public async Task K4_3_revocation_ends_a_refresh_token_and_end_session_ends_the_issuer_session()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");
        var refresh = RefreshToken(await host.SignInAsync("alice", Password, IssuerHost.OfflineScope));

        using (var revoked = await host.Client.PostAsync("/connect/revoke", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["token"] = refresh,
            ["token_type_hint"] = "refresh_token",
            ["client_id"] = IssuerHost.ClientId,
        })))
        {
            Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        }

        await AssertRefusedAsync(host, refresh);

        Assert.True(await host.SessionAuthorizesAsync());
        using (var ended = await host.Client.GetAsync($"/connect/endsession?client_id={IssuerHost.ClientId}"))
        {
            Assert.True((int)ended.StatusCode < 400, $"end-session answered {ended.StatusCode}");
        }

        Assert.False(await host.SessionAuthorizesAsync());
    }

    // K4.4 --------------------------------------------------------------------------------------

    /// <summary>K4.4 — the issuer session authorizes for 8 hours from sign-in, and using it does not
    /// move that end.</summary>
    [Fact]
    public async Task K4_4_the_issuer_session_lasts_eight_hours_from_sign_in_and_does_not_slide()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");
        _ = await host.SignInAsync("alice", Password);

        directory.Clock.Advance(TimeSpan.FromHours(4));
        Assert.True(await host.SessionAuthorizesAsync());
        directory.Clock.Advance(TimeSpan.FromHours(4) - TimeSpan.FromMinutes(1));
        Assert.True(await host.SessionAuthorizesAsync());
        directory.Clock.Advance(TimeSpan.FromMinutes(2));
        Assert.False(await host.SessionAuthorizesAsync());
    }

    /// <summary>The issuer's TOTP gives RFC 6238's SHA-1 vector, and so does the tests' own.</summary>
    [Fact]
    public void K3_the_issuer_TOTP_matches_the_RFC_6238_vector()
    {
        var secret = Encoding.ASCII.GetBytes("12345678901234567890");
        Assert.Equal("287082", Totp.Code(secret, 59 / 30));
        Assert.Equal("287082", TestTotp.Code(secret, 59 / 30));
        Assert.Equal("081804", Totp.Code(secret, 1111111109 / 30));
    }

    private static string RefreshToken(JsonElement tokens) => tokens.GetProperty("refresh_token").GetString()!;

    private static async Task<JsonElement> RefreshedAsync(IssuerHost host, string refreshToken)
    {
        var (status, body) = await host.RefreshAsync(refreshToken);
        Assert.True(status == HttpStatusCode.OK, body.ToString());
        return body;
    }

    private static async Task AssertRefusedAsync(IssuerHost host, string refreshToken)
    {
        var (status, body) = await host.RefreshAsync(refreshToken);
        Assert.Equal(HttpStatusCode.BadRequest, status);
        Assert.Equal("invalid_grant", body.GetProperty("error").GetString());
    }

    private static string Challenge() =>
        IssuerHost.Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(IssuerHost.Base64Url(RandomNumberGenerator.GetBytes(32)))));

    // K5.1 --------------------------------------------------------------------------------------

    /// <summary>K5.1 — after <c>RotateKeysAsync</c> the new key is in the published key set and the
    /// host's key source while the old key still signs; a second rotation writes nothing (I-K5).</summary>
    [Fact]
    public async Task K5_1_a_rotated_key_is_published_before_any_token_is_signed_with_it()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");
        var first = KeyIdOf(await AccessTokenAsync(host));
        Assert.Equal([first], await PublishedAsync(host));

        var rotation = await RotateAsync(directory);
        Assert.Equal(first, rotation.RetiringKeyId);
        Assert.NotEqual(first, rotation.NewKeyId);
        Assert.Equal(Stored(directory.Clock.UtcNow) + IssuerSigningKeys.ActivationDelay, rotation.Activates);

        // Within the host's reload interval the rotation is in the key set, and the old key signs.
        directory.Clock.Advance(IssuerKeyStore.ReloadInterval);
        string[] both = [.. new[] { first, rotation.NewKeyId }.Order(StringComparer.Ordinal)];
        Assert.Equal(both, await PublishedAsync(host));
        Assert.Equal(both, await HostKeysAsync(host));

        host.NewBrowser();
        Assert.Equal(first, KeyIdOf(await AccessTokenAsync(host)));

        var again = await RotateAsync(directory);
        Assert.Equal((rotation.NewKeyId, first), (again.NewKeyId, again.RetiringKeyId));
        Assert.Equal(2, await StoredKeyCountAsync(directory, "sig"));
    }

    // K5.2, K5.3 --------------------------------------------------------------------------------

    /// <summary>K5.2 and K5.3 — at activation the running host signs with the new key and the
    /// validator accepts it, while a token the old key signed still validates; after the retirement
    /// instant the old key is no longer published, and a refresh token it signed still redeems.</summary>
    /// <remarks>The bearer validator reads the real clock, so the issuer's clock starts far enough
    /// back that the activation instant falls just before the real time.</remarks>
    [Fact]
    public async Task K5_2_K5_3_the_new_key_signs_at_activation_and_the_old_key_retires_after_its_last_token()
    {
        using var directory = new IssuerDirectory();
        directory.Clock.SetTo(DateTimeOffset.UtcNow - IssuerSigningKeys.ActivationDelay - TimeSpan.FromMinutes(3));
        await using var host = await IssuerHost.StartAsync(directory);
        await EnrolAsync(directory, host, "alice");
        var first = KeyIdOf(await AccessTokenAsync(host));

        var rotation = await RotateAsync(directory);
        directory.Clock.Advance(IssuerKeyStore.ReloadInterval);
        await RefreshBearerKeysAsync(host);

        // Just before activation: the old key signs an access token and a refresh token.
        directory.Clock.SetTo(rotation.Activates - TimeSpan.FromMinutes(1));
        host.NewBrowser();
        var before = await host.SignInAsync("alice", Password, IssuerHost.OfflineScope);
        var oldToken = before.GetProperty("access_token").GetString()!;
        var refreshToken = before.GetProperty("refresh_token").GetString()!;
        Assert.Equal(first, KeyIdOf(oldToken));

        // At activation, without a restart: the new key signs, and both tokens validate.
        directory.Clock.SetTo(rotation.Activates);
        host.NewBrowser();
        var newToken = await AccessTokenAsync(host);
        Assert.Equal(rotation.NewKeyId, KeyIdOf(newToken));
        Assert.Equal(HttpStatusCode.OK, await host.ProtectedAsync(newToken));
        Assert.Equal(HttpStatusCode.OK, await host.ProtectedAsync(oldToken));

        // Until the old key's last access token has expired it stays published; then it goes.
        directory.Clock.SetTo(rotation.Activates + IssuerSigningKeys.Publication - TimeSpan.FromSeconds(1));
        Assert.Contains(first, await PublishedAsync(host));
        directory.Clock.SetTo(rotation.Activates + IssuerSigningKeys.Publication);
        Assert.Equal([rotation.NewKeyId], await PublishedAsync(host));
        Assert.Equal([rotation.NewKeyId], await HostKeysAsync(host));

        // The issuer's own refresh token, signed by the old key, still redeems; the new key signs.
        var (status, body) = await host.RefreshAsync(refreshToken);
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal(rotation.NewKeyId, KeyIdOf(body.GetProperty("access_token").GetString()!));
    }

    /// <summary>A signing key past its age is rotated by the host itself: its successor is published
    /// and waits the activation delay.</summary>
    [Fact]
    public async Task K5_a_signing_key_past_its_age_is_rotated_by_the_host()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        var first = Assert.Single(await PublishedAsync(host));

        directory.Clock.Advance(IssuerSigningKeys.KeyAge - TimeSpan.FromMinutes(2));
        Assert.Equal([first], await PublishedAsync(host));

        directory.Clock.Advance(TimeSpan.FromMinutes(2));
        var published = await PublishedAsync(host);
        Assert.Equal(2, published.Length);
        Assert.Contains(first, published);

        var stored = await StoredKeysAsync(directory, "sig");
        var successor = Assert.Single(stored, key => key.Id != first);
        Assert.Equal(Stored(directory.Clock.UtcNow) + IssuerSigningKeys.ActivationDelay, successor.Activates);
        Assert.Equal(successor.Activates + IssuerSigningKeys.Publication, stored.Single(key => key.Id == first).Retires);
    }

    // K5.4 --------------------------------------------------------------------------------------

    /// <summary>K5.4 — with its key ring gone, the host does not start: it names the failure and
    /// writes no replacement key.</summary>
    [Fact]
    public async Task K5_4_a_host_whose_key_ring_cannot_unprotect_the_keys_does_not_start_or_mint()
    {
        using var directory = new IssuerDirectory();
        await using (var host = await IssuerHost.StartAsync(directory))
        {
            Assert.Single(await PublishedAsync(host));
        }

        Directory.Delete(Path.Combine(directory.Path, "keys"), recursive: true);

        // The start-up error names the failure's type; its message is in the host's log, never in an
        // error that may travel further.
        var error = await Assert.ThrowsAnyAsync<Exception>(() => IssuerHost.StartAsync(directory));
        Assert.Contains(nameof(IssuerKeyRingException), Messages(error), StringComparison.Ordinal);
        Assert.Equal(1, await StoredKeyCountAsync(directory, "sig"));
        Assert.Equal(1, await StoredKeyCountAsync(directory, "enc"));

        static string Messages(Exception? exception)
        {
            var text = new StringBuilder();
            for (; exception is not null; exception = exception.InnerException)
            {
                text.AppendLine(exception.Message);
            }

            return text.ToString();
        }
    }

    /// <summary>K5.4 — a running host that meets a key its ring cannot unprotect is not ready and
    /// names the reason; it keeps the keys it holds and mints nothing.</summary>
    [Fact]
    public async Task K5_4_a_running_host_that_meets_an_unreadable_key_is_not_ready_and_mints_nothing()
    {
        using var directory = new IssuerDirectory();
        await using var host = await IssuerHost.StartAsync(directory);
        var first = Assert.Single(await PublishedAsync(host));
        var check = host.App.Services.GetServices<IHealthCheck>().Single(c => c.Name.Value == "platform.issuer.keys");
        Assert.Equal(HealthStatus.Healthy, (await check.CheckAsync(CancellationToken.None)).Status);

        // A key written under another key ring, as a database copied without its ring would hold.
        using (var rsa = RSA.Create(2048))
        {
            var request = new CertificateRequest("CN=foreign", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddYears(1));
            var foreign = new EphemeralDataProtectionProvider().CreateProtector(IssuerKeyRing.Purpose);
            await using var database = OpenDatabase(directory);
            database.IssuerKeys.Add(new IssuerKey
            {
                Id = certificate.Thumbprint,
                Use = "sig",
                Algorithm = "RS256",
                ProtectedKey = foreign.Protect(certificate.Export(X509ContentType.Pkcs12)),
                Created = directory.Clock.UtcNow,
                Activates = directory.Clock.UtcNow,
            });
            await database.SaveChangesAsync();
        }

        directory.Clock.Advance(IssuerKeyStore.ReloadInterval);
        var result = await check.CheckAsync(CancellationToken.None);
        Assert.Equal(HealthStatus.Unhealthy, result.Status);
        Assert.Contains("cannot be unprotected", result.Detail, StringComparison.Ordinal);

        // The keys already held are still served, and nothing new is written, however often it looks.
        directory.Clock.Advance(IssuerKeyStore.ReloadInterval);
        Assert.Equal([first], await PublishedAsync(host));
        Assert.Equal(2, await StoredKeyCountAsync(directory, "sig"));
        Assert.Equal(1, await StoredKeyCountAsync(directory, "enc"));
    }

    // K6 --------------------------------------------------------------------------------------------

    private const string Passphrase = "correct horse battery staple";

    /// <summary>K6.1 — a backup taken from a running host, restored into a fresh data directory with
    /// its own key ring, signs the existing account in with its password and authenticator, and an
    /// access token signed before the backup still validates.</summary>
    [Fact]
    public async Task K6_1_a_restored_backup_carries_every_account_and_key_to_another_key_ring()
    {
        using var source = new IssuerDirectory();
        using var store = new IssuerDirectory();
        var file = Path.Combine(store.Path, "issuer.backup");
        string token;
        await using (var host = await IssuerHost.StartAsync(source))
        {
            await EnrolAsync(source, host, "alice");
            token = await AccessTokenAsync(host);
            await using var administration = await OpenAdministrationAsync(source);
            await administration.BackupAsync(file, Passphrase, CancellationToken.None);
        }

        using var target = new IssuerDirectory(sameIssuerAs: source);
        await using (var administration = await OpenAdministrationAsync(target))
        {
            await administration.RestoreAsync(file, Passphrase, CancellationToken.None);
        }

        // The target's key ring is its own: not one Data Protection key in common.
        var targetRing = KeyRingFiles(target);
        Assert.NotEmpty(targetRing);
        Assert.Empty(targetRing.Intersect(KeyRingFiles(source)));

        await using var restored = await IssuerHost.StartAsync(target);
        Assert.Equal(HttpStatusCode.OK, await restored.ProtectedAsync(token));

        var signedIn = await AccessTokenAsync(restored);
        Assert.Equal(KeyIdOf(token), KeyIdOf(signedIn));
        Assert.Equal(HttpStatusCode.OK, await restored.ProtectedAsync(signedIn));
    }

    /// <summary>K6.2 — the backup file holds no Data Protection payload, and no private key or
    /// authenticator key in clear (I-K6).</summary>
    [Fact]
    public async Task K6_2_a_backup_holds_no_data_protection_payload_and_no_key_in_clear()
    {
        using var source = new IssuerDirectory();
        using var store = new IssuerDirectory();
        var file = Path.Combine(store.Path, "issuer.backup");
        await using (var host = await IssuerHost.StartAsync(source))
        {
            await EnrolAsync(source, host, "alice");
        }

        await RotateAsync(source);
        await using (var administration = await OpenAdministrationAsync(source))
        {
            await administration.BackupAsync(file, Passphrase, CancellationToken.None);
        }

        var backup = await File.ReadAllBytesAsync(file);

        // A Data Protection payload starts with its magic header, raw in a blob or base64url in text.
        Assert.Equal(-1, backup.AsSpan().IndexOf(DataProtectionMagic));
        Assert.Equal(-1, backup.AsSpan().IndexOf("CfDJ8"u8));

        Assert.Equal(-1, backup.AsSpan().IndexOf(Encoding.UTF8.GetBytes(source.AuthenticatorKeys["alice"])));
        var exponents = await PrivateExponentsAsync(source);
        Assert.Equal(3, exponents.Count);
        Assert.All(exponents, exponent => Assert.Equal(-1, backup.AsSpan().IndexOf(exponent)));
    }

    /// <summary>K6.3 — a wrong passphrase, a file that is not a backup, or a running host each
    /// refuse with the named error and leave the data directory byte-identical.</summary>
    [Fact]
    public async Task K6_3_a_refused_restore_names_the_reason_and_changes_nothing()
    {
        using var source = new IssuerDirectory();
        using var store = new IssuerDirectory();
        var file = Path.Combine(store.Path, "issuer.backup");
        await using (var host = await IssuerHost.StartAsync(source))
        {
            await EnrolAsync(source, host, "alice");
        }

        await using (var administration = await OpenAdministrationAsync(source))
        {
            await administration.BackupAsync(file, Passphrase, CancellationToken.None);
        }

        var text = Path.Combine(store.Path, "notes.txt");
        await File.WriteAllTextAsync(text, "not a backup");
        var database = Path.Combine(store.Path, "issuer.db");
        SqliteConnection.ClearAllPools();
        File.Copy(Path.Combine(source.Path, "issuer.db"), database);

        using var target = new IssuerDirectory();
        await using (await IssuerHost.StartAsync(target))
        {
        }

        await using var restore = await OpenAdministrationAsync(target);
        var before = Snapshot(target);
        await RefusedAsync(IssuerAdministrationError.WrongPassphrase, () => restore.RestoreAsync(file, "not the passphrase", CancellationToken.None));
        await RefusedAsync(IssuerAdministrationError.NotABackup, () => restore.RestoreAsync(text, Passphrase, CancellationToken.None));
        await RefusedAsync(IssuerAdministrationError.NotABackup, () => restore.RestoreAsync(database, Passphrase, CancellationToken.None));
        await RefusedAsync(IssuerAdministrationError.NotABackup, () => restore.RestoreAsync(Path.Combine(store.Path, "missing"), Passphrase, CancellationToken.None));
        Assert.Equal(before, Snapshot(target));

        await using var running = await IssuerHost.StartAsync(target);
        before = Snapshot(target);
        await RefusedAsync(IssuerAdministrationError.HostRunning, () => restore.RestoreAsync(file, Passphrase, CancellationToken.None));
        Assert.Equal(before, Snapshot(target));

        static async Task RefusedAsync(IssuerAdministrationError error, Func<Task> restore) =>
            Assert.Equal(error, (await Assert.ThrowsAsync<IssuerAdministrationException>(restore)).Error);
    }

    // K7 --------------------------------------------------------------------------------------------

    /// <summary>K7 — a <c>Native</c> client registers plain-HTTP loopback addresses without a port;
    /// anything else is the named configuration error on that URI's key (I-K8).</summary>
    [Theory]
    [InlineData("http://app.test/callback/")]
    [InlineData("http://localhost/callback/")]
    [InlineData("http://127.0.0.1:8080/callback/")]
    [InlineData("https://127.0.0.1/callback/")]
    [InlineData("com.example.app:/callback")]
    public void K7_a_native_client_registers_only_port_free_loopback_redirects(string redirectUri)
    {
        Assert.Equal(
            "http://[::1]/callback/",
            Assert.Single(Assert.Single(ReadClients("Native", "http://[::1]/callback/")).RedirectUris).AbsoluteUri);
        Assert.Single(ReadClients("Browser", redirectUri));

        var exception = Assert.Throws<PlatformStartupException>(() => ReadClients("Native", redirectUri));
        var error = Assert.IsType<HostStartupError>(exception.Error);
        var inner = Assert.IsType<ConfigurationError>(error.Inner);
        Assert.Equal(nameof(ConfigurationError.InvalidSetting), inner.Code);
        Assert.Contains("Platform:Issuer:Clients:cli:RedirectUris:0", inner.Detail, StringComparison.Ordinal);

        static IReadOnlyList<IssuerClientSettings> ReadClients(string kind, string redirectUri) =>
            IssuerSettings.Read(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Platform:Issuer:Issuer"] = "https://issuer.test/",
                ["Platform:Issuer:DataDirectory"] = Path.GetFullPath(Path.GetTempPath()),
                ["Platform:Issuer:Audience"] = "platform-api",
                ["Platform:Issuer:BearerProvider"] = "issuer",
                ["Platform:Issuer:Clients:cli:Kind"] = kind,
                ["Platform:Issuer:Clients:cli:RedirectUris:0"] = redirectUri,
            }).Build()).Clients;
    }

    /// <summary>K7 — the package's public API is the checked-in baseline: a change to it shows in the
    /// diff of <c>src/SubZeroDev.Platform.Issuer/PublicAPI.txt</c>. Set
    /// <c>SZD_UPDATE_PUBLIC_API=1</c> to rewrite the baseline from the build.</summary>
    [Fact]
    public void K7_the_issuer_public_api_matches_its_baseline()
    {
        var baseline = Path.Combine(
            S17MutationFixtures.FindRepositoryRoot(AppContext.BaseDirectory),
            "src", "SubZeroDev.Platform.Issuer", "PublicAPI.txt");
        var actual = string.Join('\n', PublicApi(typeof(IssuerAdministration).Assembly)) + "\n";

        if (Environment.GetEnvironmentVariable("SZD_UPDATE_PUBLIC_API") == "1")
        {
            File.WriteAllText(baseline, actual);
        }

        Assert.Equal(File.ReadAllText(baseline).ReplaceLineEndings("\n"), actual);
    }

    /// <summary>Each exported type, then each member a consumer can reach, in ordinal order.</summary>
    private static IEnumerable<string> PublicApi(Assembly assembly)
    {
        const BindingFlags declared =
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;

        foreach (var type in assembly.GetExportedTypes().OrderBy(type => type.FullName, StringComparer.Ordinal))
        {
            var kind = type.IsEnum ? "enum" : type.IsInterface ? "interface" : type.IsValueType ? "struct" : "class";
            // An enum's interfaces are the runtime's, not the package's.
            var bases = new[] { type.IsEnum || type.IsValueType ? null : type.BaseType }
                .Concat(type.IsEnum ? [] : type.GetInterfaces())
                .Where(candidate => candidate is not null && candidate != typeof(object))
                .Select(candidate => candidate!.ToString())
                .Order(StringComparer.Ordinal);
            yield return $"{kind} {type.FullName}{(bases.Any() ? " : " + string.Join(", ", bases) : "")}";

            var members = type.GetMembers(declared)
                .Where(member => member switch
                {
                    MethodBase method => !method.IsSpecialName || method is ConstructorInfo || method.Name.StartsWith("op_", StringComparison.Ordinal)
                        ? Reachable(type, method.IsPublic, method.IsFamily || method.IsFamilyOrAssembly)
                        : false,
                    FieldInfo field => !field.IsSpecialName && Reachable(type, field.IsPublic, field.IsFamily || field.IsFamilyOrAssembly),
                    PropertyInfo property => property.GetAccessors(nonPublic: true)
                        .Any(accessor => Reachable(type, accessor.IsPublic, accessor.IsFamily || accessor.IsFamilyOrAssembly)),
                    EventInfo @event => @event.AddMethod is { } add && Reachable(type, add.IsPublic, add.IsFamily || add.IsFamilyOrAssembly),
                    Type nested => nested.IsNestedPublic,
                    _ => false,
                })
                .Select(member => "  " + (member is FieldInfo { IsLiteral: true } literal
                    ? $"{literal.Name} = {literal.GetRawConstantValue()}"
                    : member.ToString()))
                .Order(StringComparer.Ordinal);
            foreach (var member in members)
            {
                yield return member;
            }
        }

        static bool Reachable(Type type, bool isPublic, bool isProtected) => isPublic || (isProtected && !type.IsSealed);
    }

    /// <summary>The first bytes of every Data Protection payload.</summary>
    private static ReadOnlySpan<byte> DataProtectionMagic => [0x09, 0xF0, 0xC9, 0xF0];

    private static async Task<IssuerAdministration> OpenAdministrationAsync(IssuerDirectory directory) =>
        await IssuerAdministration.OpenAsync(directory.Location, new FixedTime(directory.Clock.UtcNow), CancellationToken.None);

    /// <summary>The names of the Data Protection key files in the directory's key ring.</summary>
    private static string[] KeyRingFiles(IssuerDirectory directory) =>
        [.. Directory.GetFiles(Path.Combine(directory.Path, "keys")).Select(Path.GetFileName).Select(name => name!)];

    /// <summary>The private exponent of every stored key, read with the directory's own key ring.</summary>
    private static async Task<List<byte[]>> PrivateExponentsAsync(IssuerDirectory directory)
    {
        var services = new ServiceCollection();
        IssuerKeyRing.Add(services, IssuerSettings.KeyRingOf(directory.Path));
        await using var provider = services.BuildServiceProvider();
        var protector = provider.GetRequiredService<IDataProtectionProvider>().CreateProtector(IssuerKeyRing.Purpose);

        var exponents = new List<byte[]>();
        foreach (var key in await StoredKeysAsync(directory, "sig"))
        {
            exponents.Add(PrivateExponent(protector.Unprotect(key.ProtectedKey)));
        }

        foreach (var key in await StoredKeysAsync(directory, "enc"))
        {
            exponents.Add(PrivateExponent(protector.Unprotect(key.ProtectedKey)));
        }

        return exponents;

        static byte[] PrivateExponent(byte[] pkcs12)
        {
            using var certificate = X509CertificateLoader.LoadPkcs12(
                pkcs12, null, X509KeyStorageFlags.Exportable | X509KeyStorageFlags.EphemeralKeySet);
            using var rsa = certificate.GetRSAPrivateKey()!;
            return rsa.ExportParameters(includePrivateParameters: true).D!;
        }
    }

    /// <summary>Every file in the data directory and its SHA-256, except the lock (held by a running
    /// host) and SQLite's shared-memory index.</summary>
    private static SortedDictionary<string, string> Snapshot(IssuerDirectory directory)
    {
        SqliteConnection.ClearAllPools();
        var files = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var path in Directory.GetFiles(directory.Path, "*", SearchOption.AllDirectories))
        {
            var name = Path.GetRelativePath(directory.Path, path);
            if (name == "issuer.lock" || name.EndsWith("-shm", StringComparison.Ordinal))
            {
                continue;
            }

            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            files[name] = Convert.ToHexString(SHA256.HashData(stream));
        }

        return files;
    }

    /// <summary>An instant as the key rows hold it: whole milliseconds.</summary>
    private static DateTimeOffset Stored(DateTimeOffset instant) => IssuerSigningKeys.Stored(instant);

    private static async Task<string> AccessTokenAsync(IssuerHost host) =>
        (await host.SignInAsync("alice", Password)).GetProperty("access_token").GetString()!;

    /// <summary>The key id in a JWT's header.</summary>
    private static string KeyIdOf(string token)
    {
        var header = System.Buffers.Text.Base64Url.DecodeFromChars(token.AsSpan(0, token.IndexOf('.', StringComparison.Ordinal)));
        using var document = JsonDocument.Parse(header);
        return document.RootElement.GetProperty("kid").GetString()!;
    }

    /// <summary>The key ids in the published key set, in ordinal order.</summary>
    private static async Task<string[]> PublishedAsync(IssuerHost host) =>
        KeyIdsOf(await host.Client.GetStringAsync("/.well-known/jwks"));

    /// <summary>The key ids the host's bearer provider is given, in ordinal order.</summary>
    private static async Task<string[]> HostKeysAsync(IssuerHost host)
    {
        var source = host.App.Services.GetServices<IBearerKeySource>().Single(s => s.Provider == IssuerHost.Provider);
        return KeyIdsOf(await source.GetKeySetAsync(CancellationToken.None));
    }

    private static string[] KeyIdsOf(string keySet)
    {
        using var document = JsonDocument.Parse(keySet);
        return [.. document.RootElement.GetProperty("keys").EnumerateArray()
            .Select(key => key.GetProperty("kid").GetString()!)
            .Order(StringComparer.Ordinal)];
    }

    /// <summary>Makes the host's bearer provider fetch its keys now.</summary>
    private static Task RefreshBearerKeysAsync(IssuerHost host) =>
        host.App.Services.GetServices<IBackgroundWork>()
            .Single(work => work.Name.Value == $"platform.identity.key-refresh:{IssuerHost.Provider}")
            .TickAsync(CancellationToken.None);

    /// <summary>A rotation by the administrator, at the issuer's clock.</summary>
    private static async Task<KeyRotation> RotateAsync(IssuerDirectory directory)
    {
        await using var administration = await IssuerAdministration.OpenAsync(
            directory.Location, new FixedTime(directory.Clock.UtcNow), CancellationToken.None);
        return await administration.RotateKeysAsync(CancellationToken.None);
    }

    private static IssuerDbContext OpenDatabase(IssuerDirectory directory)
    {
        var options = new DbContextOptionsBuilder<IssuerDbContext>();
        IssuerDbContext.Configure(options, Path.Combine(directory.Path, "issuer.db"));
        return new IssuerDbContext(options.Options);
    }

    private static async Task<List<IssuerKey>> StoredKeysAsync(IssuerDirectory directory, string use)
    {
        await using var database = OpenDatabase(directory);
        return await database.IssuerKeys.AsNoTracking().Where(key => key.Use == use).ToListAsync();
    }

    private static async Task<int> StoredKeyCountAsync(IssuerDirectory directory, string use) =>
        (await StoredKeysAsync(directory, use)).Count;

    private static async Task<T> StoredUserAsync<T>(IssuerDirectory directory, string name, Func<IssuerUser, T> read)
    {
        var options = new DbContextOptionsBuilder<IssuerDbContext>();
        IssuerDbContext.Configure(options, Path.Combine(directory.Path, "issuer.db"));
        await using var database = new IssuerDbContext(options.Options);
        return read(await database.Users.AsNoTracking().SingleAsync(user => user.UserName == name));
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
        await using var administration = await IssuerAdministration.OpenAsync(
            directory.Location, new FixedTime(directory.Clock.UtcNow), CancellationToken.None);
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
