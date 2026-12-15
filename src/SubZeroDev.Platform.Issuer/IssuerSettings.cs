using System.Net;
using Microsoft.Extensions.Configuration;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;

namespace SubZeroDev.Platform.Issuer;

/// <summary>What kind of application a registered client is.</summary>
internal enum IssuerClientKind
{
    /// <summary>A browser application: exact redirect URIs.</summary>
    Browser,

    /// <summary>A native application: loopback redirect URIs (RFC 8252 §7.3, issuer K7).</summary>
    Native,
}

/// <summary>One registered client, as <c>Platform:Issuer:Clients:&lt;clientId&gt;</c> names it.</summary>
internal sealed record IssuerClientSettings(
    string ClientId,
    IssuerClientKind Kind,
    IReadOnlyList<Uri> RedirectUris,
    IReadOnlyList<Uri> PostLogoutRedirectUris);

/// <summary>The issuer's settings, read once at composition from <c>Platform:Issuer</c>
/// (<c>design/issuer/20-contract.md</c> § Configuration). The lifetimes are fixed, not settings.</summary>
internal sealed record IssuerSettings(
    Uri Issuer,
    string DataDirectory,
    string Audience,
    string BearerProvider,
    IReadOnlyList<IssuerClientSettings> Clients,
    string? KeyProtectionCertificate = null)
{
    internal const string SectionPath = "Platform:Issuer";

    /// <summary>Access tokens last 5 minutes (I-K4).</summary>
    internal static readonly TimeSpan AccessTokenLifetime = TimeSpan.FromMinutes(5);

    /// <summary>The issuer's own session lasts 8 hours from sign-in and does not slide.</summary>
    internal static readonly TimeSpan SessionLifetime = TimeSpan.FromHours(8);

    /// <summary>A refresh-token chain ends 8 hours after the sign-in that started it, however often
    /// it is refreshed (I-K4): the same instant the issuer session ends.</summary>
    internal static readonly TimeSpan RefreshTokenLifetime = SessionLifetime;

    /// <summary>An enrolment ticket works for 15 minutes (I-K3).</summary>
    internal static readonly TimeSpan TicketLifetime = TimeSpan.FromMinutes(15);

    /// <summary>The database file, inside the data directory.</summary>
    internal string DatabasePath => Path.Combine(DataDirectory, "issuer.db");

    /// <summary>The Data Protection key ring, inside the data directory.</summary>
    internal string KeyRingDirectory => KeyRingOf(DataDirectory);

    /// <summary>The Data Protection key ring inside <paramref name="dataDirectory"/>.</summary>
    internal static string KeyRingOf(string dataDirectory) => Path.Combine(dataDirectory, "keys");

    /// <summary>Reads and validates the section, throwing the host's named configuration error.</summary>
    internal static IssuerSettings Read(IConfiguration configuration)
    {
        var section = configuration.GetSection(SectionPath);

        var issuerText = Required(section, "Issuer");
        if (!Uri.TryCreate(issuerText, UriKind.Absolute, out var issuer) || issuer.Scheme != Uri.UriSchemeHttps
            || !string.IsNullOrEmpty(issuer.Query) || !string.IsNullOrEmpty(issuer.Fragment))
        {
            throw Invalid("Issuer", "must be an absolute https URI with no query or fragment");
        }

        // OpenIddict and the bearer provider compare the issuer as a string: one spelling, with the
        // trailing slash, is what both see.
        if (!issuer.AbsoluteUri.EndsWith('/'))
        {
            issuer = new Uri(issuer.AbsoluteUri + "/");
        }

        var dataDirectory = Required(section, "DataDirectory");
        if (!Path.IsPathFullyQualified(dataDirectory))
        {
            throw Invalid("DataDirectory", "must be an absolute path");
        }

        var audience = Required(section, "Audience");
        var bearerProvider = Required(section, "BearerProvider");

        var clients = new List<IssuerClientSettings>();
        foreach (var client in section.GetSection("Clients").GetChildren())
        {
            clients.Add(ReadClient(client));
        }

        return new IssuerSettings(issuer, dataDirectory, audience, bearerProvider, clients, ReadThumbprint(section["KeyProtectionCertificate"]));
    }

    private const string ThumbprintConstraint = "must be the 40 hexadecimal characters of a certificate's SHA-1 thumbprint";

    /// <summary>The thumbprint of the machine certificate that protects the key ring, upper-case and
    /// without the spaces a certificate viewer shows; null when unset or blank.</summary>
    internal static string? ReadThumbprint(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        var thumbprint = new string(value.Where(character => !char.IsWhiteSpace(character) && character != '\u200E').ToArray()).ToUpperInvariant();
        return thumbprint.Length == 40 && thumbprint.All(Uri.IsHexDigit) ? thumbprint : throw Invalid("KeyProtectionCertificate", ThumbprintConstraint);
    }

    private static IssuerClientSettings ReadClient(IConfigurationSection client)
    {
        var key = $"Clients:{client.Key}";
        var kindText = client["Kind"];
        if (!Enum.TryParse<IssuerClientKind>(kindText, ignoreCase: false, out var kind) || !Enum.IsDefined(kind))
        {
            throw Invalid($"{key}:Kind", "must be Browser or Native");
        }

        var redirects = Uris(
            client.GetSection("RedirectUris"),
            $"{key}:RedirectUris",
            kind == IssuerClientKind.Native ? NativeRedirectConstraint : null);
        if (redirects.Count == 0)
        {
            throw Invalid($"{key}:RedirectUris", "a client registers at least one redirect URI");
        }

        var postLogout = Uris(client.GetSection("PostLogoutRedirectUris"), $"{key}:PostLogoutRedirectUris");
        return new IssuerClientSettings(client.Key, kind, redirects, postLogout);
    }

    private static List<Uri> Uris(IConfigurationSection section, string key, Func<Uri, string?>? constraint = null)
    {
        var uris = new List<Uri>();
        foreach (var child in section.GetChildren())
        {
            if (!Uri.TryCreate(child.Value, UriKind.Absolute, out var uri) || !string.IsNullOrEmpty(uri.Fragment))
            {
                throw Invalid($"{key}:{child.Key}", "must be an absolute URI with no fragment");
            }

            if (constraint?.Invoke(uri) is { } refused)
            {
                throw Invalid($"{key}:{child.Key}", refused);
            }

            uris.Add(uri);
        }

        return uris;
    }

    /// <summary>A native client's redirect is plain HTTP to a loopback address, with no port: the app
    /// listens on whatever port it gets, and the issuer accepts any port for it (RFC 8252 §7.3, I-K8).
    /// A host name — <c>localhost</c> included — is refused, as RFC 8252 §8.3 advises.</summary>
    private static string? NativeRedirectConstraint(Uri uri) =>
        uri.Scheme == Uri.UriSchemeHttp
        && uri.HostNameType is UriHostNameType.IPv4 or UriHostNameType.IPv6
        && IPAddress.TryParse(uri.Host.Trim('[', ']'), out var address)
        && IPAddress.IsLoopback(address)
        && uri.IsDefaultPort
            ? null
            : "a Native client's redirect URI is http on a loopback address (127.0.0.1 or [::1]) with no port";

    private static string Required(IConfigurationSection section, string name)
    {
        var value = section[name];
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new PlatformStartupException(HostStartupError.Configuration(
                ConfigurationError.MissingRequiredSetting($"{SectionPath}:{name}", "the host's configuration")));
        }

        return value;
    }

    private static PlatformStartupException Invalid(string name, string constraint) =>
        new(HostStartupError.Configuration(ConfigurationError.InvalidSetting($"{SectionPath}:{name}", constraint)));
}
