using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using SubZeroDev.Platform.Core;
using SubZeroDev.Platform.Hosting;
using SubZeroDev.Platform.Issuer;

namespace SubZeroDev.Platform.Tests;

/// <summary>Issuer K8: a machine certificate can protect the issuer's key ring, so two accounts
/// (the host's service account and the administrator) open one ring. Without one, nothing changes.</summary>
public sealed class IssuerKeyProtectionTests
{
    private const string Thumbprint = "0123456789ABCDEF0123456789ABCDEF01234567";

    /// <summary>K8.1 — a ring written with a certificate is opened by a separate provider holding the
    /// same certificate, as a second account would; a provider holding another certificate, or none,
    /// cannot open it. The first key file names no DPAPI.</summary>
    [Fact]
    public void K8_1_a_ring_protected_by_a_certificate_opens_for_every_holder_of_that_certificate()
    {
        using var directory = new IssuerDirectory();
        var ring = IssuerSettings.KeyRingOf(directory.Path);
        using var certificate = NewCertificate("CN=ring");
        using var other = NewCertificate("CN=other");

        var sealedValue = Protector(ring, certificate).Protect("signing key material");
        var keyFile = File.ReadAllText(Assert.Single(Directory.GetFiles(ring, "key-*.xml")));
        Assert.Contains("EncryptedData", keyFile, StringComparison.Ordinal);
        Assert.DoesNotContain("dpapi", keyFile, StringComparison.OrdinalIgnoreCase);

        // A second account is a second process with its own provider over the same files.
        Assert.Equal("signing key material", Protector(ring, certificate).Unprotect(sealedValue));

        Assert.ThrowsAny<CryptographicException>(() => Protector(ring, other).Unprotect(sealedValue));
        Assert.ThrowsAny<CryptographicException>(() => Protector(ring, certificate: null).Unprotect(sealedValue));
    }

    /// <summary>K8.2 — a thumbprint is read as the 40 hexadecimal characters a certificate viewer
    /// shows, with or without spaces and in either case; anything else is a named configuration
    /// error, and an unset or blank setting means the ring stays protected for the current user.</summary>
    [Theory]
    [InlineData("0123456789abcdef0123456789abcdef01234567", Thumbprint)]
    [InlineData("01 23 45 67 89 AB CD EF 01 23 45 67 89 AB CD EF 01 23 45 67", Thumbprint)]
    [InlineData(Thumbprint, Thumbprint)]
    [InlineData("", null)]
    [InlineData("   ", null)]
    [InlineData(null, null)]
    public void K8_2_a_thumbprint_is_normalised_and_a_blank_one_means_no_certificate(string? written, string? expected)
    {
        Assert.Equal(expected, ReadSettings(written).KeyProtectionCertificate);
    }

    /// <summary>K8.2 — a value that is not a SHA-1 thumbprint is refused at start-up.</summary>
    [Theory]
    [InlineData("not-a-thumbprint")]
    [InlineData("0123456789ABCDEF")]
    [InlineData("0123456789ABCDEF0123456789ABCDEF0123456G")]
    public void K8_2_a_value_that_is_not_a_thumbprint_is_a_named_configuration_error(string written)
    {
        var exception = Assert.Throws<PlatformStartupException>(() => ReadSettings(written));
        var inner = Assert.IsType<ConfigurationError>(Assert.IsType<HostStartupError>(exception.Error).Inner);
        Assert.Equal(nameof(ConfigurationError.InvalidSetting), inner.Code);
        Assert.Contains("Platform:Issuer:KeyProtectionCertificate", inner.Detail, StringComparison.Ordinal);
    }

    /// <summary>K8.3 — a certificate the machine does not hold is refused by name, by the
    /// administration tools (<see cref="IssuerAdministrationError.KeyProtectionCertificateUnavailable"/>)
    /// and by the host's configuration, and nothing is opened or written.</summary>
    [Fact]
    public async Task K8_3_a_certificate_the_machine_does_not_hold_is_refused_by_name()
    {
        using var directory = new IssuerDirectory();
        var location = directory.Location with { KeyProtectionCertificate = Thumbprint };

        var exception = await Assert.ThrowsAsync<IssuerAdministrationException>(
            () => IssuerAdministration.OpenAsync(location, CancellationToken.None));
        Assert.Equal(IssuerAdministrationError.KeyProtectionCertificateUnavailable, exception.Error);
        Assert.Contains(Thumbprint, exception.Message, StringComparison.Ordinal);
        Assert.False(File.Exists(Path.Combine(directory.Path, "issuer.db")));
        Assert.False(Directory.Exists(IssuerSettings.KeyRingOf(directory.Path)));
    }

    /// <summary>K8.4 — the issuer's own secrets round-trip through a ring protected by a
    /// certificate: a signing key written by one provider is read by another.</summary>
    [Fact]
    public void K8_4_the_issuer_purpose_protects_and_unprotects_under_a_certificate_ring()
    {
        using var directory = new IssuerDirectory();
        var ring = IssuerSettings.KeyRingOf(directory.Path);
        using var certificate = NewCertificate("CN=ring");

        var payload = RandomNumberGenerator.GetBytes(2048);
        var sealedKey = ProtectorFor(ring, certificate).Protect(payload);
        Assert.Equal(payload, ProtectorFor(ring, certificate).Unprotect(sealedKey));
    }

    private static IDataProtector Protector(string ring, X509Certificate2? certificate)
    {
        var services = new ServiceCollection();
        IssuerKeyRing.Add(services, ring, certificate);
        return services.BuildServiceProvider().GetRequiredService<IDataProtectionProvider>().CreateProtector("proof.v1");
    }

    private static IDataProtector ProtectorFor(string ring, X509Certificate2 certificate)
    {
        var services = new ServiceCollection();
        IssuerKeyRing.Add(services, ring, certificate);
        return services.BuildServiceProvider().GetRequiredService<IDataProtectionProvider>().CreateProtector(IssuerKeyRing.Purpose);
    }

    private static X509Certificate2 NewCertificate(string subject)
    {
        using var rsa = RSA.Create(2048);
        var request = new CertificateRequest(subject, rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        using var created = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddYears(1));
        return X509CertificateLoader.LoadPkcs12(created.Export(X509ContentType.Pfx, "x"), "x", X509KeyStorageFlags.Exportable);
    }

    private static IssuerSettings ReadSettings(string? thumbprint)
    {
        var values = new Dictionary<string, string?>
        {
            ["Platform:Issuer:Issuer"] = "https://issuer.test/",
            ["Platform:Issuer:DataDirectory"] = Path.GetFullPath(Path.GetTempPath()),
            ["Platform:Issuer:Audience"] = "platform-api",
            ["Platform:Issuer:BearerProvider"] = "issuer",
        };
        if (thumbprint is not null)
        {
            values["Platform:Issuer:KeyProtectionCertificate"] = thumbprint;
        }

        return IssuerSettings.Read(new ConfigurationBuilder().AddInMemoryCollection(values).Build());
    }
}
