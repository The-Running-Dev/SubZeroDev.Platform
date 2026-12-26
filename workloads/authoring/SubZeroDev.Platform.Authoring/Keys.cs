using System.Security.Cryptography;
using System.Text;

namespace SubZeroDev.Platform.Authoring;

/// <summary>The providers a member's own key may be for.</summary>
internal static class Providers
{
    public const string Anthropic = "anthropic";
    public const string OpenAi = "openai";

    public static bool Known(string provider) => provider is Anthropic or OpenAi;
}

/// <summary>The member's key a run uses: which provider, and which version of the key.</summary>
internal sealed record KeyUse(string Provider, string Version);

/// <summary>A key as it is stored: never in the clear.</summary>
internal sealed record StoredKey(string Provider, string Version, string Sealed, long CreatedAt);

/// <summary>Encrypts a key with AES-GCM under the deployment's secret, bound to the member, the
/// provider and the version, so a row moved to another of any of them does not open.</summary>
internal sealed class KeyVault(byte[] secret)
{
    private const int NonceBytes = 12;
    private const int TagBytes = 16;

    private readonly byte[] key = HKDF.DeriveKey(HashAlgorithmName.SHA256, secret, 32, info: "authoring-member-keys-v1"u8.ToArray());

    public static KeyVault Open(string secretPath)
    {
        var secret = File.ReadAllBytes(secretPath);
        return secret.Length >= 32
            ? new KeyVault(secret)
            : throw new InvalidOperationException("'Authoring:MemberKeys:SecretPath' must name a file of at least 32 bytes.");
    }

    public string Seal(string text, Member member, KeyUse use)
    {
        var plain = Encoding.UTF8.GetBytes(text);
        var sealedBytes = new byte[NonceBytes + TagBytes + plain.Length];
        var all = sealedBytes.AsSpan();
        RandomNumberGenerator.Fill(all[..NonceBytes]);
        using var cipher = new AesGcm(key, TagBytes);
        cipher.Encrypt(all[..NonceBytes], plain, all[(NonceBytes + TagBytes)..], all.Slice(NonceBytes, TagBytes), Bound(member, use));
        return Convert.ToBase64String(sealedBytes);
    }

    /// <summary><see langword="null"/> when the secret has changed or the row was altered.</summary>
    public string? Unseal(string stored, Member member, KeyUse use)
    {
        try
        {
            var all = Convert.FromBase64String(stored).AsSpan();
            var plain = new byte[all.Length - NonceBytes - TagBytes];
            using var cipher = new AesGcm(key, TagBytes);
            cipher.Decrypt(all[..NonceBytes], all[(NonceBytes + TagBytes)..], all.Slice(NonceBytes, TagBytes), plain, Bound(member, use));
            return Encoding.UTF8.GetString(plain);
        }
        catch (Exception exception) when (exception is CryptographicException or FormatException or ArgumentException or OverflowException)
        {
            return null;
        }
    }

    // NUL cannot appear in any of the parts, so no two sets of them join to the same bytes.
    private static byte[] Bound(Member member, KeyUse use) =>
        Encoding.UTF8.GetBytes(string.Join('\0', member.Tenant, member.Issuer, member.Subject, use.Provider, use.Version));
}

/// <summary>A member's own keys: stored encrypted, listed without their value, replaced and
/// deleted. No operation gives one back.</summary>
internal sealed class KeyService(AuthoringStore store, IEnumerable<KeyVault> vaults, TimeProvider time)
{
    private readonly KeyVault? vault = vaults.SingleOrDefault();

    public bool Available => vault is not null;

    public Task<List<StoredKey>> ListAsync(Member member, CancellationToken cancellationToken) =>
        store.KeysAsync(member, cancellationToken);

    public async Task<Reply> SetAsync(Member member, string provider, string text, CancellationToken cancellationToken)
    {
        if (vault is null)
        {
            return Reply.Refusal(503, "keys_unavailable");
        }

        if (!Providers.Known(provider) || text.Length is < 10 or > 500 || text.Any(c => c is <= ' ' or > '~'))
        {
            return Reply.Refusal(400, "request_malformed");
        }

        var use = new KeyUse(provider, Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant());
        await store.PutKeyAsync(
            member,
            new StoredKey(provider, use.Version, vault.Seal(text, member, use), time.GetUtcNow().ToUnixTimeSeconds()),
            cancellationToken).ConfigureAwait(false);
        return new Reply(200, []);
    }

    public async Task<Reply> DeleteAsync(Member member, string provider, CancellationToken cancellationToken)
    {
        await store.DeleteKeyAsync(member, provider, cancellationToken).ConfigureAwait(false);
        return new Reply(200, []);
    }

    /// <summary>The key a run fixed, or why it can no longer be used.</summary>
    public async Task<(string? Key, string? Refusal)> OpenAsync(Member member, KeyUse use, CancellationToken cancellationToken)
    {
        var stored = (await store.KeysAsync(member, cancellationToken).ConfigureAwait(false))
            .SingleOrDefault(key => key.Provider == use.Provider);
        if (stored is null)
        {
            return (null, "key_deleted");
        }

        if (stored.Version != use.Version)
        {
            return (null, "key_replaced");
        }

        return vault?.Unseal(stored.Sealed, member, use) is { } text ? (text, null) : (null, "key_unreadable");
    }
}
