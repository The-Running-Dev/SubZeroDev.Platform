using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using SubZeroDev.Platform.Abstractions;

namespace SubZeroDev.Platform.Issuer;

/// <summary>RFC 4648 base32 without padding: the form authenticator apps take a key in.</summary>
internal static class Base32
{
    private const string Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

    internal static string Encode(ReadOnlySpan<byte> data)
    {
        var text = new StringBuilder((data.Length * 8 + 4) / 5);
        int buffer = 0, bits = 0;
        foreach (var value in data)
        {
            buffer = (buffer << 8) | value;
            bits += 8;
            while (bits >= 5)
            {
                text.Append(Alphabet[(buffer >> (bits - 5)) & 31]);
                bits -= 5;
            }
        }

        if (bits > 0)
        {
            text.Append(Alphabet[(buffer << (5 - bits)) & 31]);
        }

        return text.ToString();
    }

    /// <summary>The bytes, or null when <paramref name="text"/> is not base32.</summary>
    internal static byte[]? Decode(string text)
    {
        var bytes = new List<byte>(text.Length * 5 / 8);
        int buffer = 0, bits = 0;
        foreach (var character in text)
        {
            var index = Alphabet.IndexOf(char.ToUpperInvariant(character), StringComparison.Ordinal);
            if (index < 0)
            {
                return null;
            }

            buffer = (buffer << 5) | index;
            bits += 5;
            if (bits >= 8)
            {
                bytes.Add((byte)(buffer >> (bits - 8)));
                bits -= 8;
            }
        }

        return [.. bytes];
    }
}

/// <summary>RFC 6238 time-based one-time codes: HMAC-SHA-1, 30-second steps, six digits — the
/// parameters every authenticator app assumes.</summary>
internal static class Totp
{
    internal const int StepSeconds = 30;

    /// <summary>A new authenticator key: 160 random bits, base32.</summary>
    internal static string NewKey() => Base32.Encode(RandomNumberGenerator.GetBytes(20));

    internal static long Step(DateTimeOffset instant) => instant.ToUnixTimeSeconds() / StepSeconds;

    internal static string Code(byte[] secret, long step)
    {
        Span<byte> counter = stackalloc byte[8];
        BinaryPrimitives.WriteInt64BigEndian(counter, step);
        Span<byte> hash = stackalloc byte[20];
#pragma warning disable CA5350 // RFC 6238's default, and the only algorithm authenticator apps all accept.
        HMACSHA1.HashData(secret, counter, hash);
#pragma warning restore CA5350
        var offset = hash[^1] & 0x0F;
        var value = (BinaryPrimitives.ReadInt32BigEndian(hash[offset..]) & 0x7FFFFFFF) % 1_000_000;
        return value.ToString("D6", CultureInfo.InvariantCulture);
    }

    /// <summary>The step <paramref name="code"/> belongs to, within one step either side of now and
    /// after <paramref name="lastAccepted"/>; or null. A code already accepted in its step is refused.</summary>
    internal static long? Match(string key, string code, DateTimeOffset now, long lastAccepted)
    {
        var secret = Base32.Decode(key);
        if (secret is null || secret.Length == 0 || code.Length != 6 || !code.All(char.IsAsciiDigit))
        {
            return null;
        }

        var given = Encoding.ASCII.GetBytes(code);
        var current = Step(now);
        for (var step = current - 1; step <= current + 1; step++)
        {
            if (step > lastAccepted
                && CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(Code(secret, step)), given))
            {
                return step;
            }
        }

        return null;
    }
}

/// <summary>Identity's authenticator step, with the last accepted time step recorded so a code is
/// accepted once. It reads time from the host's clock.</summary>
internal sealed class IssuerAuthenticatorTokenProvider(IClock clock) : IUserTwoFactorTokenProvider<IssuerUser>
{
    internal const string Name = "IssuerAuthenticator";
    internal const string LoginProvider = "[Issuer]";
    internal const string LastStepName = "LastAcceptedStep";

    public async Task<bool> CanGenerateTwoFactorTokenAsync(UserManager<IssuerUser> manager, IssuerUser user) =>
        !string.IsNullOrEmpty(await manager.GetAuthenticatorKeyAsync(user).ConfigureAwait(false));

    // The code comes from the person's app; the issuer never generates or sends one.
    public Task<string> GenerateAsync(string purpose, UserManager<IssuerUser> manager, IssuerUser user) =>
        Task.FromResult(string.Empty);

    public async Task<bool> ValidateAsync(string purpose, string token, UserManager<IssuerUser> manager, IssuerUser user)
    {
        var key = await manager.GetAuthenticatorKeyAsync(user).ConfigureAwait(false);
        if (string.IsNullOrEmpty(key))
        {
            return false;
        }

        var step = Totp.Match(key, token, clock.UtcNow, await LastStepAsync(manager, user).ConfigureAwait(false));
        if (step is null)
        {
            return false;
        }

        // The write carries the user's concurrency stamp, so two requests racing with one code
        // cannot both be accepted.
        var recorded = await manager.SetAuthenticationTokenAsync(
            user, LoginProvider, LastStepName, step.Value.ToString(CultureInfo.InvariantCulture)).ConfigureAwait(false);
        return recorded.Succeeded;
    }

    internal static async Task<long> LastStepAsync(UserManager<IssuerUser> manager, IssuerUser user) =>
        long.TryParse(
            await manager.GetAuthenticationTokenAsync(user, LoginProvider, LastStepName).ConfigureAwait(false),
            NumberStyles.Integer,
            CultureInfo.InvariantCulture,
            out var step)
            ? step
            : long.MinValue;
}

/// <summary>Identity's EF user store, except that authenticator keys are Data Protection payloads at
/// rest (I-K6): Identity itself stores them in clear.</summary>
internal sealed class IssuerUserStore(IssuerDbContext context, IDataProtectionProvider protection, IdentityErrorDescriber? describer = null)
    : UserOnlyStore<IssuerUser, IssuerDbContext>(context, describer)
{
    internal const string Purpose = "SubZeroDev.Platform.Issuer.AuthenticatorKey";

    private readonly IDataProtector _protector = protection.CreateProtector(Purpose);

    public override Task SetAuthenticatorKeyAsync(IssuerUser user, string key, CancellationToken cancellationToken) =>
        base.SetAuthenticatorKeyAsync(user, _protector.Protect(key), cancellationToken);

    public override async Task<string?> GetAuthenticatorKeyAsync(IssuerUser user, CancellationToken cancellationToken)
    {
        var stored = await base.GetAuthenticatorKeyAsync(user, cancellationToken).ConfigureAwait(false);
        return stored is null ? null : _protector.Unprotect(stored);
    }
}
