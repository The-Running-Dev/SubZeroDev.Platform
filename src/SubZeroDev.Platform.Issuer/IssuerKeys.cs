using System.Buffers.Text;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.DataProtection.KeyManagement;
using Microsoft.AspNetCore.DataProtection.Repositories;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using OpenIddict.Server;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Issuer;

/// <summary>A stored key the host's key ring cannot unprotect. The host never mints a new key over
/// it: the cause is a database copied without a backup, and the remedy is to restore one.</summary>
internal sealed class IssuerKeyRingException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>The issuer's signing and encryption keys. Prepared once, on first need: the migration and
/// the key check run before the bearer provider's first key fetch, which precedes the modules'
/// start-up work, and before OpenIddict first reads its options.</summary>
internal sealed class IssuerKeyStore(
    IssuerSettings settings,
    IServiceScopeFactory scopes,
    IDataProtectionProvider protection,
    IOptions<KeyManagementOptions> keyManagement,
    IClock clock)
{
    internal const string Signing = "sig";
    internal const string Encryption = "enc";
    private const string Purpose = "SubZeroDev.Platform.Issuer.Keys.v1";

    private readonly Lock _gate = new();
    private Prepared? _prepared;
    private string? _failure;

    /// <summary>Why the store could not be prepared, or null.</summary>
    internal string? Failure => Volatile.Read(ref _failure);

    /// <summary>The current signing certificate.</summary>
    internal X509Certificate2 SigningCertificate => EnsureReady().Signing;

    /// <summary>The current encryption certificate.</summary>
    internal X509Certificate2 EncryptionCertificate => EnsureReady().Encryption;

    /// <summary>The published key set: the signing keys' public halves, as a JWKS document.</summary>
    internal string KeySet => EnsureReady().KeySet;

    /// <summary>Migrates the database and makes sure an active key of each use exists.</summary>
    internal Prepared EnsureReady()
    {
        var prepared = Volatile.Read(ref _prepared);
        if (prepared is not null)
        {
            return prepared;
        }

        lock (_gate)
        {
            if (_prepared is not null)
            {
                return _prepared;
            }

            try
            {
                RequireKeyRing();
                Directory.CreateDirectory(settings.DataDirectory);
                using var scope = scopes.CreateScope();
                var database = scope.ServiceProvider.GetRequiredService<IssuerDbContext>();
                database.Database.Migrate();

                var protector = protection.CreateProtector(Purpose);
                var signing = Current(database, protector, Signing);
                var encryption = Current(database, protector, Encryption);
                _prepared = new Prepared(signing, encryption, KeySetOf([signing]));
                Volatile.Write(ref _failure, null);
                return _prepared;
            }
            catch (Exception exception)
            {
                Volatile.Write(ref _failure, exception is IssuerKeyRingException
                    ? exception.Message
                    : "the issuer database could not be opened or migrated");
                throw;
            }
        }
    }

    /// <summary>The host's Data Protection must persist in the issuer's key ring: a key protected by
    /// any other ring would not survive a backup and restore of the data directory.</summary>
    private void RequireKeyRing()
    {
        var expected = Path.GetFullPath(settings.KeyRingDirectory).TrimEnd(Path.DirectorySeparatorChar);
        var actual = keyManagement.Value.XmlRepository is FileSystemXmlRepository repository
            ? Path.GetFullPath(repository.Directory.FullName).TrimEnd(Path.DirectorySeparatorChar)
            : null;

        if (!string.Equals(expected, actual, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
        {
            throw new IssuerKeyRingException(
                "the host's Data Protection key ring is not the issuer's; "
                + $"keys must persist in {settings.KeyRingDirectory}");
        }
    }

    private X509Certificate2 Current(IssuerDbContext database, IDataProtector protector, string use)
    {
        var now = clock.UtcNow;
        var stored = database.IssuerKeys
            .Where(key => key.Use == use && key.Retires == null)
            .AsEnumerable()
            .Where(key => key.Activates <= now)
            .OrderByDescending(key => key.Activates)
            .FirstOrDefault();

        if (stored is not null)
        {
            try
            {
                return Load(protector.Unprotect(stored.ProtectedKey));
            }
            catch (CryptographicException exception)
            {
                throw new IssuerKeyRingException(
                    $"stored issuer key '{stored.Id}' cannot be unprotected with this host's key ring; "
                    + "restore the issuer from a backup", exception);
            }
        }

        var pkcs12 = Create(use, now);
        var certificate = Load(pkcs12);
        database.IssuerKeys.Add(new IssuerKey
        {
            Id = certificate.Thumbprint,
            Use = use,
            Algorithm = use == Signing ? "RS256" : "RSA-OAEP",
            ProtectedKey = protector.Protect(pkcs12),
            Created = now,
            Activates = now,
        });
        database.SaveChanges();
        return certificate;
    }

    /// <summary>A self-signed RSA-2048 certificate whose key usage OpenIddict accepts for the use.</summary>
    private static byte[] Create(string use, DateTimeOffset now)
    {
        using var rsa = RSA.Create(2048);
        var request = new CertificateRequest(
            $"CN=SubZeroDev.Platform.Issuer {use}", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509KeyUsageExtension(
            use == Signing ? X509KeyUsageFlags.DigitalSignature : X509KeyUsageFlags.KeyEncipherment, critical: true));

        using var certificate = request.CreateSelfSigned(now.AddDays(-1), now.AddYears(10));
        return certificate.Export(X509ContentType.Pkcs12);
    }

    private static X509Certificate2 Load(byte[] pkcs12) =>
        X509CertificateLoader.LoadPkcs12(pkcs12, password: null, X509KeyStorageFlags.EphemeralKeySet);

    /// <summary>Builds the JWKS by hand from the public parameters, so no token library type is named
    /// here (I-I12).</summary>
    internal static string KeySetOf(IEnumerable<X509Certificate2> certificates)
    {
        using var buffer = new MemoryStream();
        using (var json = new Utf8JsonWriter(buffer))
        {
            json.WriteStartObject();
            json.WriteStartArray("keys");
            foreach (var certificate in certificates)
            {
                using var rsa = certificate.GetRSAPublicKey()
                    ?? throw new InvalidOperationException("An issuer signing key is not an RSA key.");
                var parameters = rsa.ExportParameters(includePrivateParameters: false);
                json.WriteStartObject();
                json.WriteString("kty", "RSA");
                json.WriteString("use", "sig");
                json.WriteString("alg", "RS256");
                json.WriteString("kid", certificate.Thumbprint);
                json.WriteString("n", Base64Url.EncodeToString(parameters.Modulus));
                json.WriteString("e", Base64Url.EncodeToString(parameters.Exponent));
                json.WriteEndObject();
            }

            json.WriteEndArray();
            json.WriteEndObject();
        }

        return Encoding.UTF8.GetString(buffer.ToArray());
    }

    /// <summary>The prepared keys.</summary>
    internal sealed record Prepared(X509Certificate2 Signing, X509Certificate2 Encryption, string KeySet);
}

/// <summary>Hands the stored keys to OpenIddict. The certificate overloads are applied through a
/// scratch builder, so this package names no token library type (I-I12).</summary>
internal sealed class IssuerServerKeys(IssuerKeyStore store) : IConfigureOptions<OpenIddictServerOptions>
{
    public void Configure(OpenIddictServerOptions options)
    {
        var scratch = new ServiceCollection();
        new OpenIddictServerBuilder(scratch)
            .AddSigningCertificate(store.SigningCertificate)
            .AddEncryptionCertificate(store.EncryptionCertificate);

        foreach (var descriptor in scratch)
        {
            if (descriptor.ImplementationInstance is IConfigureOptions<OpenIddictServerOptions> configure)
            {
                configure.Configure(options);
            }
        }
    }
}

/// <summary>The bearer provider's keys, from inside the host (I-I22): the issuer's published signing
/// keys, with no network fetch.</summary>
internal sealed class IssuerKeySource(IssuerSettings settings, IssuerKeyStore store) : IBearerKeySource
{
    public string Provider => settings.BearerProvider;

    public ValueTask<string> GetKeySetAsync(CancellationToken cancellationToken) => ValueTask.FromResult(store.KeySet);
}

/// <summary>Readiness: the database opens, and an active key exists and unprotects.</summary>
internal sealed class IssuerReadinessCheck(IssuerKeyStore store) : IHealthCheck
{
    public HealthCheckName Name { get; } = new("platform.issuer.keys");

    public HealthCheckKind Kind => HealthCheckKind.Readiness;

    public HealthCheckCriticality Criticality => HealthCheckCriticality.Required;

    public TimeSpan Timeout => TimeSpan.FromSeconds(5);

    public bool TouchesExternalDependency => false;

    public Task<HealthCheckResult> CheckAsync(CancellationToken cancellationToken)
    {
        try
        {
            store.EnsureReady();
            return Task.FromResult(new HealthCheckResult(HealthStatus.Healthy, null, new Dictionary<string, string>()));
        }
        catch (Exception)
        {
            return Task.FromResult(new HealthCheckResult(
                HealthStatus.Unhealthy, store.Failure ?? "the issuer's keys are not ready", new Dictionary<string, string>()));
        }
    }
}
