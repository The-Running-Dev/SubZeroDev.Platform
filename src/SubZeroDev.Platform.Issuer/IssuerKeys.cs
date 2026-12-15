using System.Buffers.Text;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.DataProtection.KeyManagement;
using Microsoft.AspNetCore.DataProtection.Repositories;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Primitives;
using OpenIddict.Server;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Issuer;

/// <summary>A stored key the host's key ring cannot unprotect. The host never mints a new key over
/// it: the cause is a database copied without a backup, and the remedy is to restore one.</summary>
internal sealed class IssuerKeyRingException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>The issuer's Data Protection key ring: one place, so the host and the administration
/// tools protect and unprotect with the same keys.</summary>
internal static class IssuerKeyRing
{
    internal const string ApplicationName = "SubZeroDev.Platform.Issuer";

    /// <summary>The purpose stored issuer keys are protected under.</summary>
    internal const string Purpose = "SubZeroDev.Platform.Issuer.Keys.v1";

    /// <summary>Persists Data Protection in <paramref name="directory"/>. With a
    /// <paramref name="certificate"/> the ring is protected by it, so every account that can use its
    /// private key opens the same ring (a service account and an administrator, in service mode).
    /// Without one, on Windows, the ring is protected for the current user, so the administration
    /// tools run as the host's user.</summary>
    internal static void Add(IServiceCollection services, string directory, X509Certificate2? certificate = null)
    {
        var protection = services.AddDataProtection()
            .SetApplicationName(ApplicationName)
            .PersistKeysToFileSystem(new DirectoryInfo(directory));
        if (certificate is not null)
        {
            protection.ProtectKeysWithCertificate(certificate);
        }
        else if (OperatingSystem.IsWindows())
        {
            protection.ProtectKeysWithDpapi();
        }
    }

    /// <summary>Finds the key-protection certificate in the machine's personal store.</summary>
    /// <param name="thumbprint">The certificate's SHA-1 thumbprint, as <see cref="IssuerSettings"/> normalises it.</param>
    /// <exception cref="IssuerKeyRingException">No such certificate, or this account cannot use its
    /// private key.</exception>
    internal static X509Certificate2 LoadCertificate(string thumbprint)
    {
        using var store = new X509Store(StoreName.My, StoreLocation.LocalMachine);
        try
        {
            store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
        }
        catch (CryptographicException exception)
        {
            throw new IssuerKeyRingException(
                $"The machine's certificate store cannot be opened, so the certificate with thumbprint {thumbprint} cannot be found.", exception);
        }

        var found = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, validOnly: false);
        var certificate = found.Count == 1 ? found[0] : null;
        if (certificate is null)
        {
            throw new IssuerKeyRingException(
                $"No certificate with thumbprint {thumbprint} is in the machine's personal store.");
        }

        // Decrypting is what needs the private key: a certificate whose key this account cannot use
        // would only fail later, on the first protected value. Say so now.
        try
        {
            using var key = certificate.GetRSAPrivateKey();
            if (key is null)
            {
                throw new IssuerKeyRingException(
                    $"The certificate with thumbprint {thumbprint} has no private key.");
            }

            _ = key.KeySize;
            key.Decrypt(key.Encrypt([1], RSAEncryptionPadding.OaepSHA1), RSAEncryptionPadding.OaepSHA1);
        }
        catch (CryptographicException exception)
        {
            certificate.Dispose();
            throw new IssuerKeyRingException(
                $"This account cannot use the private key of the certificate with thumbprint {thumbprint}.", exception);
        }

        return certificate;
    }
}

/// <summary>The signing key's lifecycle (I-K5). A key is written <see cref="ActivationDelay"/> before
/// it signs, so every validator holds it first; the key it replaces stops signing at that instant and
/// stays published for <see cref="Publication"/> more, until every access token it signed has
/// expired. Shared by the host's automatic rotation and <see cref="IssuerAdministration.RotateKeysAsync"/>.</summary>
internal static class IssuerSigningKeys
{
    internal const string Signing = "sig";
    internal const string Encryption = "enc";

    /// <summary>The active signing key is replaced once it has signed for this long.</summary>
    internal static readonly TimeSpan KeyAge = TimeSpan.FromDays(90);

    /// <summary>How long a new key is published before it signs. Longer than the host's reload
    /// interval plus the longest key refresh interval a bearer provider accepts (one day).</summary>
    internal static readonly TimeSpan ActivationDelay = TimeSpan.FromDays(2);

    /// <summary>The largest clock tolerance a bearer provider accepts.</summary>
    internal static readonly TimeSpan ClockTolerance = TimeSpan.FromMinutes(5);

    /// <summary>How long a replaced key stays published after its successor activates: the longest
    /// access token it can have signed, plus clock tolerance.</summary>
    internal static readonly TimeSpan Publication = IssuerSettings.AccessTokenLifetime + ClockTolerance;

    /// <summary>How long a key that is no longer published still verifies the issuer's own refresh
    /// tokens, which it signed and which outlive any access token.</summary>
    internal static readonly TimeSpan Verification = IssuerSettings.RefreshTokenLifetime;

    /// <summary>Writes a new signing key that activates after <see cref="ActivationDelay"/> and sets
    /// the active key to retire after it. With no signing key at all, the new key is active at once;
    /// with a key already pending, nothing is written and the pending key is returned.</summary>
    internal static KeyRotation Rotate(IssuerDbContext database, IDataProtector protector, DateTimeOffset now)
    {
        now = Stored(now);
        using var transaction = database.Database.BeginTransaction();
        var keys = database.IssuerKeys.Where(key => key.Use == Signing).ToList();
        var active = keys.Where(key => key.Activates <= now).MaxBy(key => key.Activates);
        var pending = keys.Where(key => key.Activates > now).MinBy(key => key.Activates);
        if (pending is not null)
        {
            return new KeyRotation(pending.Id, pending.Activates, active?.Id);
        }

        if (active is not null)
        {
            // A key this process cannot read is one it must not rotate away from: the new key would
            // be protected with a ring the host does not hold.
            Unprotect(protector, active);
        }

        var activates = active is null ? now : now + ActivationDelay;
        var created = Write(database, protector, Signing, now, activates);
        if (active is not null)
        {
            active.Retires = activates + Publication;
        }

        database.SaveChanges();
        transaction.Commit();
        return new KeyRotation(created.Id, activates, active?.Id);
    }

    /// <summary><paramref name="instant"/> in whole milliseconds, as a key row holds it, so a
    /// rotation reports the instants it stored.</summary>
    internal static DateTimeOffset Stored(DateTimeOffset instant) =>
        new(instant.UtcTicks - (instant.UtcTicks % TimeSpan.TicksPerMillisecond), TimeSpan.Zero);

    /// <summary>Adds a new key row of <paramref name="use"/>, active from <paramref name="activates"/>.</summary>
    internal static IssuerKey Write(IssuerDbContext database, IDataProtector protector, string use, DateTimeOffset now, DateTimeOffset activates)
    {
        var pkcs12 = Create(use, activates);
        using var certificate = Load(pkcs12);
        var key = new IssuerKey
        {
            Id = certificate.Thumbprint,
            Use = use,
            Algorithm = use == Signing ? "RS256" : "RSA-OAEP",
            ProtectedKey = protector.Protect(pkcs12),
            Created = now,
            Activates = activates,
        };
        database.IssuerKeys.Add(key);
        return key;
    }

    /// <summary>The stored key's certificate, or the named key-ring failure.</summary>
    internal static X509Certificate2 Unprotect(IDataProtector protector, IssuerKey stored)
    {
        try
        {
            return Load(protector.Unprotect(stored.ProtectedKey));
        }
        catch (CryptographicException exception)
        {
            throw new IssuerKeyRingException(Unreadable(stored.Id), exception);
        }
    }

    /// <summary>The failure for a stored key this host's key ring cannot unprotect.</summary>
    internal static string Unreadable(string id) =>
        $"stored issuer key '{id}' cannot be unprotected with this host's key ring; restore the issuer from a backup";

    /// <summary>A self-signed RSA-2048 certificate whose key usage OpenIddict accepts for the use.
    /// Its validity starts at a fixed past instant, so no clock decides whether it may sign: the key
    /// rows do. It ends ten years after activation, so a later key always sorts first.</summary>
    private static byte[] Create(string use, DateTimeOffset activates)
    {
        using var rsa = RSA.Create(2048);
        var request = new CertificateRequest(
            $"CN=SubZeroDev.Platform.Issuer {use}", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509KeyUsageExtension(
            use == Signing ? X509KeyUsageFlags.DigitalSignature : X509KeyUsageFlags.KeyEncipherment, critical: true));

        using var certificate = request.CreateSelfSigned(
            new DateTimeOffset(2020, 1, 1, 0, 0, 0, TimeSpan.Zero), activates.AddYears(10));
        return certificate.Export(X509ContentType.Pkcs12);
    }

    private static X509Certificate2 Load(byte[] pkcs12) =>
        X509CertificateLoader.LoadPkcs12(pkcs12, password: null, X509KeyStorageFlags.EphemeralKeySet);
}

/// <summary>The issuer's signing and encryption keys, as of the host's clock. Prepared on first need:
/// the migration and the key check run before the bearer provider's first key fetch, which precedes
/// the modules' start-up work, and before OpenIddict first reads its options. After that the store
/// re-reads the key rows every <see cref="ReloadInterval"/> and at each key's activation and
/// retirement, so a rotation written by another process is published, and a new key signs, without a
/// restart. When the signing keys change, OpenIddict's options are rebuilt.</summary>
internal sealed class IssuerKeyStore(
    IssuerSettings settings,
    IServiceScopeFactory scopes,
    IDataProtectionProvider protection,
    IOptions<KeyManagementOptions> keyManagement,
    IClock clock) : IOptionsChangeTokenSource<OpenIddictServerOptions>, IDisposable
{
    /// <summary>How often the store re-reads the key rows.</summary>
    internal static readonly TimeSpan ReloadInterval = TimeSpan.FromMinutes(1);

    private readonly Lock _gate = new();
    private readonly Dictionary<string, X509Certificate2> _certificates = new(StringComparer.Ordinal);
    private CancellationTokenSource _changes = new();
    private Keys? _keys;
    private string? _failure;
    private IssuerDataLock? _dataLock;

    /// <summary>Why the keys could not be read, or null.</summary>
    internal string? Failure => Volatile.Read(ref _failure);

    /// <summary>The certificate that signs now.</summary>
    internal X509Certificate2 SigningCertificate => Current().Signing;

    /// <summary>The published key set: the signing keys' public halves, as a JWKS document.</summary>
    internal string KeySet => Current().KeySet;

    /// <inheritdoc/>
    public string? Name => Options.DefaultName;

    /// <inheritdoc/>
    public IChangeToken GetChangeToken() => new CancellationChangeToken(Volatile.Read(ref _changes).Token);

    /// <summary>Migrates the database and reads the keys, once. Throws the named failure.</summary>
    internal Keys EnsureReady()
    {
        var keys = Volatile.Read(ref _keys);
        if (keys is not null)
        {
            return keys;
        }

        lock (_gate)
        {
            if (_keys is not null)
            {
                return _keys;
            }

            try
            {
                RequireKeyRing();
                _dataLock ??= IssuerDataLock.ForHost(settings.DataDirectory);
                using var scope = scopes.CreateScope();
                scope.ServiceProvider.GetRequiredService<IssuerDbContext>().Database.Migrate();
                var read = Read(clock.UtcNow);
                Volatile.Write(ref _keys, read);
                Volatile.Write(ref _failure, null);
                return read;
            }
            catch (Exception exception)
            {
                Volatile.Write(ref _failure, Describe(exception));
                throw;
            }
        }
    }

    /// <summary>The keys as of now: re-read when a reload or a key transition is due. A failed re-read
    /// keeps the keys already held and records the reason, which fails readiness until a re-read
    /// succeeds; it never mints a key over one it cannot read.</summary>
    internal Keys Current()
    {
        var held = EnsureReady();
        var now = clock.UtcNow;
        if (now < held.NextRead)
        {
            return held;
        }

        Keys next;
        lock (_gate)
        {
            held = _keys!;
            if (now < held.NextRead)
            {
                return held;
            }

            try
            {
                next = Read(now);
                Volatile.Write(ref _failure, null);
            }
            catch (Exception exception)
            {
                Volatile.Write(ref _failure, Describe(exception));
                next = held with { NextRead = now + ReloadInterval };
            }

            Volatile.Write(ref _keys, next);
        }

        if (!string.Equals(next.Serving, held.Serving, StringComparison.Ordinal))
        {
            var previous = Interlocked.Exchange(ref _changes, new CancellationTokenSource());
            previous.Cancel();
        }

        return next;
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        _dataLock?.Dispose();
        _changes.Dispose();
        foreach (var certificate in _certificates.Values)
        {
            certificate.Dispose();
        }
    }

    private static string Describe(Exception exception) => exception is IssuerKeyRingException or IssuerDataInUseException
        ? exception.Message
        : "the issuer database could not be opened or migrated";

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

    /// <summary>Reads the key rows as of <paramref name="now"/>. Every key the host publishes or
    /// verifies with is unprotected before anything is written, so an unreadable ring fails here and
    /// mints nothing. A first start writes the first keys; a signing key past its age is rotated.</summary>
    private Keys Read(DateTimeOffset now)
    {
        using var scope = scopes.CreateScope();
        var database = scope.ServiceProvider.GetRequiredService<IssuerDbContext>();
        var protector = protection.CreateProtector(IssuerKeyRing.Purpose);

        var rows = database.IssuerKeys.AsNoTracking().ToList();
        if (!rows.Any(key => key.Use == IssuerSigningKeys.Signing) || !rows.Any(key => key.Use == IssuerSigningKeys.Encryption))
        {
            // Nothing is written beside a key this host cannot read.
            foreach (var row in rows)
            {
                Certificate(protector, row);
            }
        }

        var written = false;
        if (!rows.Any(key => key.Use == IssuerSigningKeys.Signing))
        {
            IssuerSigningKeys.Rotate(database, protector, now);
            written = true;
        }

        if (!rows.Any(key => key.Use == IssuerSigningKeys.Encryption))
        {
            IssuerSigningKeys.Write(database, protector, IssuerSigningKeys.Encryption, now, now);
            database.SaveChanges();
            written = true;
        }

        if (written)
        {
            rows = database.IssuerKeys.AsNoTracking().ToList();
        }

        var keys = Arrange(rows, protector, now);
        if (keys.RotationDue)
        {
            IssuerSigningKeys.Rotate(database, protector, now);
            keys = Arrange(database.IssuerKeys.AsNoTracking().ToList(), protector, now);
        }

        return keys;
    }

    private Keys Arrange(List<IssuerKey> rows, IDataProtector protector, DateTimeOffset now)
    {
        var signing = rows.Where(key => key.Use == IssuerSigningKeys.Signing).OrderBy(key => key.Activates).ToList();
        var active = signing.Last(key => key.Activates <= now);
        var pending = signing.Where(key => key.Activates > now).ToList();

        // Published: what validators must hold. Verifying: what OpenIddict reads its own refresh
        // tokens with. A pending key is in neither OpenIddict list, so it cannot sign early.
        var published = signing.Where(key => key == active || key.Activates > now || key.Retires > now).ToList();
        var verifying = signing
            .Where(key => key == active || (key.Activates <= now && key.Retires + IssuerSigningKeys.Verification > now))
            .ToList();
        var encryption = rows.Where(key => key.Use == IssuerSigningKeys.Encryption && key.Activates <= now && key.Retires == null)
            .MaxBy(key => key.Activates)
            ?? throw new IssuerKeyRingException("the issuer database holds no active encryption key");

        var next = now + ReloadInterval;
        foreach (var key in signing)
        {
            foreach (var instant in new[] { key.Activates, key.Retires, key.Retires + IssuerSigningKeys.Verification })
            {
                if (instant > now && instant < next)
                {
                    next = instant.Value;
                }
            }
        }

        var verification = verifying.Select(key => Certificate(protector, key)).ToList();
        return new Keys(
            Certificate(protector, active),
            verification,
            Certificate(protector, encryption),
            KeySetOf(published.Select(key => Certificate(protector, key))),
            string.Join(',', verifying.Select(key => key.Id).Prepend(active.Id).Append(encryption.Id)),
            pending.Count == 0 && active.Activates + IssuerSigningKeys.KeyAge <= now,
            next);
    }

    private X509Certificate2 Certificate(IDataProtector protector, IssuerKey stored)
    {
        if (!_certificates.TryGetValue(stored.Id, out var certificate))
        {
            certificate = IssuerSigningKeys.Unprotect(protector, stored);
            _certificates[stored.Id] = certificate;
        }

        return certificate;
    }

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

    /// <summary>The keys as of one instant.</summary>
    /// <param name="Signing">The key that signs.</param>
    /// <param name="Verification">The keys OpenIddict verifies its own tokens with: the signing key,
    /// and replaced keys until their last refresh token has expired.</param>
    /// <param name="Encryption">The encryption key.</param>
    /// <param name="KeySet">The published JWKS: pending, active and replaced-but-unexpired keys.</param>
    /// <param name="Serving">The identity of what OpenIddict is given; a change rebuilds its options.</param>
    /// <param name="RotationDue">The signing key has passed its age and has no successor.</param>
    /// <param name="NextRead">When the rows are next read: the reload interval, or a key's next
    /// transition if sooner.</param>
    internal sealed record Keys(
        X509Certificate2 Signing,
        IReadOnlyList<X509Certificate2> Verification,
        X509Certificate2 Encryption,
        string KeySet,
        string Serving,
        bool RotationDue,
        DateTimeOffset NextRead);
}

/// <summary>Hands the stored keys to OpenIddict: the signing key and those still verifying, and the
/// encryption key. OpenIddict signs with the certificate that expires last, which is the active key.
/// The certificate overloads are applied through a scratch builder, so this package names no token
/// library type (I-I12).</summary>
internal sealed class IssuerServerKeys(IssuerKeyStore store) : IConfigureOptions<OpenIddictServerOptions>
{
    public void Configure(OpenIddictServerOptions options)
    {
        // The keys already held: a rebuild runs inside the store's change, never a re-read.
        var keys = store.EnsureReady();
        var scratch = new ServiceCollection();
        var builder = new OpenIddictServerBuilder(scratch);
        foreach (var certificate in keys.Verification)
        {
            builder.AddSigningCertificate(certificate);
        }

        builder.AddEncryptionCertificate(keys.Encryption);

        foreach (var descriptor in scratch)
        {
            if (descriptor.ImplementationInstance is IConfigureOptions<OpenIddictServerOptions> configure)
            {
                configure.Configure(options);
            }
        }
    }
}

/// <summary>Brings the keys up to date before each request reaches OpenIddict or the key set, so a
/// key activates, and a replaced key retires, at its instant without a restart.</summary>
internal sealed class IssuerKeyCheck(IssuerKeyStore store) : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use((context, following) =>
        {
            store.Current();
            return following(context);
        });
        next(app);
    };
}

/// <summary>The bearer provider's keys, from inside the host (I-I22): the issuer's published signing
/// keys, with no network fetch.</summary>
internal sealed class IssuerKeySource(IssuerSettings settings, IssuerKeyStore store) : IBearerKeySource
{
    public string Provider => settings.BearerProvider;

    public ValueTask<string> GetKeySetAsync(CancellationToken cancellationToken) => ValueTask.FromResult(store.KeySet);
}

/// <summary>Readiness: the database opens, and every key the host publishes or verifies with
/// unprotects.</summary>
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
            store.Current();
        }
        catch (Exception)
        {
            // The failure is recorded below.
        }

        var failure = store.Failure;
        return Task.FromResult(failure is null
            ? new HealthCheckResult(HealthStatus.Healthy, null, new Dictionary<string, string>())
            : new HealthCheckResult(HealthStatus.Unhealthy, failure, new Dictionary<string, string>()));
    }
}
