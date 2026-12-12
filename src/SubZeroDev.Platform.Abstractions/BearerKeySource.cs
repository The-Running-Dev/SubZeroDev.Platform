namespace SubZeroDev.Platform.Abstractions;

/// <summary>Supplies a bearer provider's verification keys from inside the host, for a provider
/// configured with <c>Platform:Identity:Bearer:&lt;name&gt;:KeySource = Host</c>. An issuer composed
/// into the same host implements it, so the validator never fetches the host's own keys over the
/// network (I-I22).</summary>
/// <remarks>Read at start-up, before the listener opens, and then on the provider's
/// <c>KeyRefreshInterval</c>; never while a request is authenticated. The document is the protocol's
/// format, a JSON Web Key Set, so no token-library type crosses this seam (I-I12).</remarks>
public interface IBearerKeySource
{
    /// <summary>The bearer provider name this source serves: the <c>&lt;name&gt;</c> in
    /// <c>Platform:Identity:Bearer:&lt;name&gt;</c>, compared without regard to case.</summary>
    string Provider { get; }

    /// <summary>The current verification key set, as a JSON Web Key Set document. Public RSA or EC
    /// keys only. A failure or an invalid document keeps the previous set in use and reports the key
    /// set Degraded, exactly as a failed discovery fetch does.</summary>
    ValueTask<string> GetKeySetAsync(CancellationToken cancellationToken);
}
