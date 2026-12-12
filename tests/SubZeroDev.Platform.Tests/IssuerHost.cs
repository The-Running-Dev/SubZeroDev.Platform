using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.Platform.Abstractions;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.Identity;
using SubZeroDev.Platform.Issuer;
using SubZeroDev.Platform.Testing;

namespace SubZeroDev.Platform.Tests;

/// <summary>A data directory for one issuer, deleted with everything in it when the test ends.</summary>
internal sealed class IssuerDirectory : IDisposable
{
    internal IssuerDirectory()
    {
        Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"platform-issuer-{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path);
        Port = FreePort();
        Issuer = new Uri($"https://127.0.0.1:{Port}/");
        Clock = NowClock();
        AuthenticatorKeys = new(StringComparer.Ordinal);
    }

    /// <summary>A fresh, empty data directory, with its own key ring, for the same issuer as
    /// <paramref name="sameIssuerAs"/>: the same port, issuer URI, clock and authenticators, as a
    /// machine the issuer is restored onto would have. Run one host at a time across the two.</summary>
    internal IssuerDirectory(IssuerDirectory sameIssuerAs)
    {
        Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"platform-issuer-{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path);
        Port = sameIssuerAs.Port;
        Issuer = sameIssuerAs.Issuer;
        Clock = sameIssuerAs.Clock;
        AuthenticatorKeys = sameIssuerAs.AuthenticatorKeys;
    }

    internal string Path { get; }

    /// <summary>The port every host on this directory listens on, fixed up front so the issuer URI
    /// (which the tokens carry) is known before the host starts.</summary>
    internal int Port { get; }

    internal Uri Issuer { get; }

    internal IssuerLocation Location => new(Path, Issuer);

    /// <summary>The issuer's clock, shared by every host on this directory so a restart never runs
    /// it backwards past a code already accepted. It starts at the real time: OpenIddict and Identity
    /// keep their own.</summary>
    internal FakeClock Clock { get; }

    /// <summary>Each enrolled account's authenticator key, as the enrolment page showed it.</summary>
    internal Dictionary<string, string> AuthenticatorKeys { get; }

    /// <summary>The next code from <paramref name="name"/>'s authenticator: the clock moves one time
    /// step first, so the code is never one the issuer has already accepted.</summary>
    internal string NextCode(string name)
    {
        Clock.Advance(TimeSpan.FromSeconds(TestTotp.StepSeconds));
        return CurrentCode(name);
    }

    /// <summary>The code <paramref name="name"/>'s authenticator shows now.</summary>
    internal string CurrentCode(string name) => TestTotp.Code(AuthenticatorKeys[name], Clock.UtcNow);

    private static FakeClock NowClock()
    {
        var clock = new FakeClock();
        clock.SetTo(DateTimeOffset.UtcNow);
        return clock;
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        try
        {
            Directory.Delete(Path, recursive: true);
        }
        catch (IOException)
        {
            // A handle the runtime has not yet let go of; the directory is under the temp folder.
        }
    }

    private static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }
}

/// <summary>The issuer K2 test host: the issuer and the Identity module composed side by side over
/// HTTPS, with a bearer provider (<c>KeySource: Host</c>) taking its keys from the issuer in-process,
/// and a route that answers only to an account principal.</summary>
internal sealed class IssuerHost : IAsyncDisposable
{
    internal const string Provider = "issuer";
    internal const string Audience = "platform-api";
    internal const string ClientId = "app";
    internal const string RedirectUri = "https://app.test/callback";
    internal const string ProtectedPath = "/protected";
    internal const string DefaultScope = "openid profile";
    internal const string OfflineScope = "openid profile offline_access";

    private static readonly X509Certificate2 Certificate = CreateCertificate();

    private readonly IssuerDirectory _directory;

    private IssuerHost(WebApplication app, IssuerDirectory directory)
    {
        App = app;
        _directory = directory;
        Client = NewClient(directory);
    }

    internal WebApplication App { get; }

    /// <summary>A browser: cookies kept, redirects not followed, the test certificate trusted.</summary>
    internal HttpClient Client { get; private set; }

    /// <summary>Replaces the browser with a fresh one: no cookies, so no session.</summary>
    internal void NewBrowser()
    {
        Client.Dispose();
        Client = NewClient(_directory);
    }

    /// <summary>Starts a host on <paramref name="directory"/>. With <paramref name="composeIssuer"/>
    /// false the host has the same bearer route and provider, but its keys come from
    /// <paramref name="keySet"/> instead of an issuer. <paramref name="moreSettings"/> adds to (or
    /// overrides) the configuration, such as another client.</summary>
    internal static async Task<IssuerHost> StartAsync(
        IssuerDirectory directory,
        bool composeIssuer = true,
        string? keySet = null,
        IReadOnlyDictionary<string, string?>? moreSettings = null)
    {
        var bearer = $"Platform:Identity:Bearer:{Provider}";
        var settings = new Dictionary<string, string?>
        {
            [$"{bearer}:Issuer"] = directory.Issuer.AbsoluteUri,
            [$"{bearer}:KeySource"] = "Host",
            [$"{bearer}:Audiences:0"] = Audience,
        };

        if (composeIssuer)
        {
            settings["Platform:Issuer:Issuer"] = directory.Issuer.AbsoluteUri;
            settings["Platform:Issuer:DataDirectory"] = directory.Path;
            settings["Platform:Issuer:Audience"] = Audience;
            settings["Platform:Issuer:BearerProvider"] = Provider;
            settings[$"Platform:Issuer:Clients:{ClientId}:Kind"] = "Browser";
            settings[$"Platform:Issuer:Clients:{ClientId}:RedirectUris:0"] = RedirectUri;
        }

        foreach (var (key, value) in moreSettings ?? new Dictionary<string, string?>())
        {
            settings[key] = value;
        }

        var (app, _) = await WebHostUnderTest.StartAsync(
            services =>
            {
                services.AddSingleton<IPlatformModule>(new IdentityModule());
                if (composeIssuer)
                {
                    services.AddPlatformIssuer();
                }
            },
            settings,
            composeOperatedDefaults: false,
            postCompose: services =>
            {
                services.AddSingleton<IAuditSink>(new RecordingAuditSink("test-durable", isDurable: true));
                services.AddSingleton<IClock>(directory.Clock);
                if (keySet is not null)
                {
                    services.AddSingleton<IBearerKeySource>(new StaticKeySource(Provider, keySet));
                }
            },
            mapEndpoints: app =>
            {
                if (composeIssuer)
                {
                    app.MapPlatformIssuer();
                }

                app.MapGet(ProtectedPath, (ICurrentPrincipal principal) =>
                        principal.Current.Kind == PrincipalKind.Account
                            ? Results.Text(principal.Current.Claims?.FindFirst("sub")?.Value ?? string.Empty)
                            : Results.Unauthorized())
                    .ExemptFromPlatformAuthorization(
                        "Issuer K2 test route: it answers to an account principal itself, so the test sees "
                        + "the bearer provider's verdict without a permission model.");
            },
            configureHost: builder =>
            {
                builder.WebHost.UseKestrelHttpsConfiguration();
                builder.WebHost.ConfigureKestrel(kestrel =>
                    kestrel.Listen(IPAddress.Loopback, directory.Port, listen => listen.UseHttps(Certificate)));
            });

        return new IssuerHost(app, directory);
    }

    private static HttpClient NewClient(IssuerDirectory directory)
    {
#pragma warning disable CA2000 // The handler is owned by the client, which the host disposes.
        var handler = new HttpClientHandler
        {
            AllowAutoRedirect = false,
            UseCookies = true,
            CookieContainer = new CookieContainer(),
            ServerCertificateCustomValidationCallback = HttpClientHandler.DangerousAcceptAnyServerCertificateValidator,
        };
#pragma warning restore CA2000
        return new HttpClient(handler, disposeHandler: true) { BaseAddress = directory.Issuer };
    }

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await App.DisposeAsync();
        SqliteConnection.ClearAllPools();
    }

    /// <summary>Follows an enrolment link, sets the password and enters a code from the key the page
    /// shows — the next one, or <paramref name="code"/> when given. On success the key is kept for the
    /// account's later sign-ins.</summary>
    internal async Task<HttpResponseMessage> EnrolAsync(Uri link, string password, string? code = null)
    {
        using var form = await Client.GetAsync(link);
        Assert.Equal(HttpStatusCode.OK, form.StatusCode);
        var html = await form.Content.ReadAsStringAsync();
        var name = WebUtility.HtmlDecode(Regex.Match(html, "<strong id=\"account\">([^<]+)</strong>").Groups[1].Value);
        var key = AuthenticatorKey(html);

        var fields = HiddenFields(html);
        fields["password"] = password;
        fields["confirm"] = password;
        _directory.Clock.Advance(TimeSpan.FromSeconds(TestTotp.StepSeconds));
        fields["code"] = code ?? TestTotp.Code(key, _directory.Clock.UtcNow);

        var response = await Client.PostAsync("/account/enrol", new FormUrlEncodedContent(fields));
        if (response.StatusCode == HttpStatusCode.OK)
        {
            _directory.AuthenticatorKeys[name] = key;
        }

        return response;
    }

    /// <summary>The authenticator key an enrolment page shows, without its grouping spaces.</summary>
    internal static string AuthenticatorKey(string html) =>
        Regex.Match(html, "<code id=\"authenticator-key\">([A-Z2-7 ]+)</code>").Groups[1].Value.Replace(" ", string.Empty, StringComparison.Ordinal);

    /// <summary>Runs code + PKCE S256 from the authorize request to the token response, signing in
    /// with <paramref name="name"/>, <paramref name="password"/> and the next authenticator code.</summary>
    internal async Task<JsonElement> SignInAsync(
        string name,
        string password,
        string scope = DefaultScope,
        string clientId = ClientId,
        string redirectUri = RedirectUri)
    {
        var (verifier, fields) = await BeginSignInAsync(scope, clientId, redirectUri);
        fields["name"] = name;
        fields["password"] = password;

        using var passwordStep = await Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(fields));
        var codePage = await passwordStep.Content.ReadAsStringAsync();
        Assert.True(passwordStep.StatusCode == HttpStatusCode.OK, codePage);

        var codeFields = HiddenFields(codePage);
        codeFields["code"] = _directory.NextCode(name);
        using var signedIn = await Client.PostAsync("/account/sign-in", new FormUrlEncodedContent(codeFields));
        Assert.Equal(HttpStatusCode.Redirect, signedIn.StatusCode);

        return await FinishSignInAsync(signedIn.Headers.Location!, verifier, clientId, redirectUri);
    }

    /// <summary>Starts code + PKCE S256: the authorize request, and the sign-in page it sends the
    /// browser to. Returns the verifier and the page's hidden fields.</summary>
    internal async Task<(string Verifier, Dictionary<string, string> Fields)> BeginSignInAsync(
        string scope = DefaultScope,
        string clientId = ClientId,
        string redirectUri = RedirectUri)
    {
        var verifier = Base64Url(RandomNumberGenerator.GetBytes(32));
        var challenge = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));

        using var authorize = await Client.GetAsync(AuthorizeUri(challenge, clientId, redirectUri, scope: scope));
        Assert.Equal(HttpStatusCode.Redirect, authorize.StatusCode);
        var signInPage = Resolve(authorize.Headers.Location!);
        Assert.Equal("/account/sign-in", signInPage.AbsolutePath);

        using var page = await Client.GetAsync(signInPage);
        Assert.Equal(HttpStatusCode.OK, page.StatusCode);
        return (verifier, HiddenFields(await page.Content.ReadAsStringAsync()));
    }

    /// <summary>From a signed-in redirect back to authorize, through the callback, to the token
    /// response.</summary>
    internal async Task<JsonElement> FinishSignInAsync(
        Uri location,
        string verifier,
        string clientId = ClientId,
        string redirectUri = RedirectUri)
    {
        using var resumed = await Client.GetAsync(Resolve(location));
        Assert.Equal(HttpStatusCode.Redirect, resumed.StatusCode);
        var callback = resumed.Headers.Location!;
        Assert.StartsWith(redirectUri + "?", callback.AbsoluteUri, StringComparison.Ordinal);
        var code = QueryHelpers.ParseQuery(callback.Query)["code"].ToString();
        Assert.False(string.IsNullOrEmpty(code));

        using var token = await Client.PostAsync("/connect/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "authorization_code",
            ["code"] = code,
            ["redirect_uri"] = redirectUri,
            ["client_id"] = clientId,
            ["code_verifier"] = verifier,
        }));
        var body = await token.Content.ReadAsStringAsync();
        Assert.True(token.StatusCode == HttpStatusCode.OK, body);
        return JsonDocument.Parse(body).RootElement.Clone();
    }

    /// <summary>A refresh-token grant. Returns the status and the body.</summary>
    internal async Task<(HttpStatusCode Status, JsonElement Body)> RefreshAsync(string refreshToken)
    {
        using var response = await Client.PostAsync("/connect/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "refresh_token",
            ["refresh_token"] = refreshToken,
            ["client_id"] = ClientId,
        }));
        return (response.StatusCode, JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.Clone());
    }

    /// <summary>Whether an authorize request goes straight back to the client with a code, as it
    /// does while the browser's issuer session lasts, rather than to the sign-in page.</summary>
    internal async Task<bool> SessionAuthorizesAsync()
    {
        var challenge = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(Base64Url(RandomNumberGenerator.GetBytes(32)))));
        using var authorize = await Client.GetAsync(AuthorizeUri(challenge));
        Assert.Equal(HttpStatusCode.Redirect, authorize.StatusCode);
        var location = Resolve(authorize.Headers.Location!);
        if (location.AbsoluteUri.StartsWith(RedirectUri, StringComparison.Ordinal))
        {
            return true;
        }

        Assert.Equal("/account/sign-in", location.AbsolutePath);
        return false;
    }

    /// <summary>A GET of the protected route, with the token if one is given.</summary>
    internal async Task<HttpStatusCode> ProtectedAsync(string? token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, ProtectedPath);
        if (token is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        }

        using var response = await Client.SendAsync(request);
        return response.StatusCode;
    }

    internal static string AuthorizeUri(
        string? challenge,
        string clientId = ClientId,
        string redirectUri = RedirectUri,
        string method = "S256",
        string scope = DefaultScope)
    {
        var query = new Dictionary<string, string?>
        {
            ["client_id"] = clientId,
            ["redirect_uri"] = redirectUri,
            ["response_type"] = "code",
            ["scope"] = scope,
            ["state"] = "k2-state",
        };
        if (challenge is not null)
        {
            query["code_challenge"] = challenge;
            query["code_challenge_method"] = method;
        }

        return QueryHelpers.AddQueryString("/connect/authorize", query);
    }

    internal Uri Resolve(Uri location) => location.IsAbsoluteUri ? location : new Uri(Client.BaseAddress!, location);

    internal static string Base64Url(byte[] bytes) => System.Buffers.Text.Base64Url.EncodeToString(bytes);

    internal static Dictionary<string, string> HiddenFields(string html) =>
        Regex.Matches(html, "<input type=\"hidden\" name=\"([^\"]+)\" value=\"([^\"]*)\">")
            .ToDictionary(
                match => WebUtility.HtmlDecode(match.Groups[1].Value),
                match => WebUtility.HtmlDecode(match.Groups[2].Value),
                StringComparer.Ordinal);

    private static X509Certificate2 CreateCertificate()
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=127.0.0.1", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddIpAddress(IPAddress.Loopback);
        request.CertificateExtensions.Add(names.Build());
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension([new Oid("1.3.6.1.5.5.7.3.1")], critical: false));
        using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));

        // SChannel will not serve an ephemeral key, so the certificate goes through PKCS#12 once.
        return X509CertificateLoader.LoadPkcs12(certificate.Export(X509ContentType.Pkcs12), password: null);
    }

    /// <summary>A key source with a fixed document: the host that does not compose the issuer.</summary>
    private sealed class StaticKeySource(string provider, string document) : IBearerKeySource
    {
        public string Provider => provider;

        public ValueTask<string> GetKeySetAsync(CancellationToken cancellationToken) => ValueTask.FromResult(document);
    }
}

/// <summary>RFC 6238 TOTP written for the tests from the RFC, apart from the issuer's own: SHA-1, six
/// digits, 30-second steps, base32 keys.</summary>
internal static class TestTotp
{
    internal const int StepSeconds = 30;

    internal static string Code(string base32Key, DateTimeOffset instant) =>
        Code(FromBase32(base32Key), instant.ToUnixTimeSeconds() / StepSeconds);

    internal static string Code(byte[] secret, long step)
    {
        Span<byte> counter = stackalloc byte[8];
        System.Buffers.Binary.BinaryPrimitives.WriteInt64BigEndian(counter, step);
#pragma warning disable CA5350 // RFC 6238's default, and what authenticator apps compute.
        var hash = HMACSHA1.HashData(secret, counter);
#pragma warning restore CA5350
        var offset = hash[^1] & 0x0F;
        var binary = ((hash[offset] & 0x7F) << 24) | (hash[offset + 1] << 16) | (hash[offset + 2] << 8) | hash[offset + 3];
        return (binary % 1_000_000).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }

    private static byte[] FromBase32(string text)
    {
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        var bytes = new List<byte>();
        int buffer = 0, bits = 0;
        foreach (var character in text)
        {
            buffer = (buffer << 5) | alphabet.IndexOf(character, StringComparison.Ordinal);
            bits += 5;
            if (bits >= 8)
            {
                bits -= 8;
                bytes.Add((byte)(buffer >> bits));
                buffer &= (1 << bits) - 1;
            }
        }

        return [.. bytes];
    }
}
