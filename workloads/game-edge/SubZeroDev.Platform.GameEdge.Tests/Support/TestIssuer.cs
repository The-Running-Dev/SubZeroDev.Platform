using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace SubZeroDev.Platform.GameEdge.Tests.Support;

/// <summary>The bearer issuers every terminate-mode test class pins: the members-style <c>game</c>
/// provider and, since G4 S7, the owner's <c>operators</c> provider beside it, so every terminate-mode
/// proof runs with both configured (S7.4). It is pinned through the
/// process environment, which is shared, so a second issuer in a second class would overwrite the first
/// under parallel test classes; one owner removes the race. The factory hands its settings to the entry
/// point flattened, with every parent key present as an empty value, and Identity refuses a provider
/// section that carries a value — environment variables reach the configuration without that
/// flattening. Only a terminate-mode host composes Identity, so no other class reads them.</summary>
internal static class TestIssuer
{
    public const string Issuer = "https://issuer.test";
    public const string Audience = "game.test";
    public const string KeyId = "issuer-key-1";
    public const string OperatorsIssuer = "https://operators.test";
    public const string OperatorsKeyId = "operators-key-1";

    /// <summary>The issuer's signing key. Reading it pins the issuer, because the static constructor
    /// runs first.</summary>
    public static ECDsa Key { get; }

    /// <summary>The operators issuer's signing key: a different key from the <c>game</c> provider's.</summary>
    public static ECDsa OperatorsKey { get; }

    static TestIssuer()
    {
        Key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        OperatorsKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        Pin("game", Issuer, Key, KeyId);
        Pin("operators", OperatorsIssuer, OperatorsKey, OperatorsKeyId);
    }

    private static void Pin(string provider, string issuer, ECDsa key, string keyId)
    {
        var parameters = key.ExportParameters(includePrivateParameters: false);
        var jwks = JsonSerializer.Serialize(new
        {
            keys = new[]
            {
                new
                {
                    kty = "EC",
                    crv = "P-256",
                    x = Base64Url.EncodeToString(parameters.Q.X),
                    y = Base64Url.EncodeToString(parameters.Q.Y),
                    kid = keyId,
                    use = "sig",
                    alg = "ES256",
                },
            },
        });

        Environment.SetEnvironmentVariable($"Platform__Identity__Bearer__{provider}__Issuer", issuer);
        Environment.SetEnvironmentVariable($"Platform__Identity__Bearer__{provider}__SigningKeys", jwks);
        Environment.SetEnvironmentVariable($"Platform__Identity__Bearer__{provider}__Audiences__0", Audience);
        Environment.SetEnvironmentVariable($"Platform__Identity__Bearer__{provider}__Algorithms__0", "ES256");
    }

    /// <summary>Pins the issuer. A class that starts a terminate-mode host calls it before the first
    /// host starts, even if no test of the class makes a token.</summary>
    public static void Pin()
    {
    }

    /// <summary>A token for <paramref name="subject"/> that the pinned issuer's keys accept, unless
    /// <paramref name="key"/> or <paramref name="issuer"/> says otherwise.</summary>
    public static string Token(string subject, ECDsa? key = null, string issuer = Issuer, long issuedSecondsAgo = 0) =>
        Sign(subject, key ?? Key, KeyId, issuer, Audience, issuedSecondsAgo);

    /// <summary>A token for <paramref name="subject"/> from the operators issuer, for
    /// <paramref name="audience"/>.</summary>
    public static string OperatorsToken(string subject, string audience = Audience) =>
        Sign(subject, OperatorsKey, OperatorsKeyId, OperatorsIssuer, audience, 0);

    private static string Sign(string subject, ECDsa key, string keyId, string issuer, string audience, long issuedSecondsAgo)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds() - issuedSecondsAgo;
        var header = Encode(new { alg = "ES256", kid = keyId, typ = "JWT" });
        var payload = Encode(new { iss = issuer, sub = subject, aud = audience, iat = now, nbf = now, exp = now + 300 });
        var input = header + "." + payload;
        return input + "." + Base64Url.EncodeToString(key.SignData(Encoding.ASCII.GetBytes(input), HashAlgorithmName.SHA256));
    }

    private static string Encode(object value) => Base64Url.EncodeToString(JsonSerializer.SerializeToUtf8Bytes(value));
}
