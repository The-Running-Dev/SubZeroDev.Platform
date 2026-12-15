# Contract — the bundled issuer

**Document status:** Contract. Derived from [`10-design.md`](10-design.md). It is authoritative for
every public signature the issuer slices add. A slice that needs a signature this document does not
carry stops, and asks for an amendment. Once a signature exists in the tree, the tree is its copy,
and this document keeps only the why, the invariants and the error semantics.

## Invariants

The `I-K` prefix names the bundled issuer's invariants. `K` was chosen because no other sequence
uses it, and it cannot be misread as a phase. The issuer belongs to D5, ecosystem Phase 8. Each
invariant's record is added to `design/state/invariants/` by the slice whose test enforces it.

- **I-K1** — The issuer package's public surface exposes no OpenIddict, ASP.NET Core Identity, EF
  Core or QRCoder type. Enforced by a public-API test.
- **I-K2** — No token is issued for an account that lacks a password or a verified authenticator.
  An account that is locked out, or that has been reset and not re-enrolled, cannot sign in.
- **I-K3** — An enrolment ticket works once, and for at most 15 minutes after it was issued.
  Issuing a ticket for an account invalidates every earlier ticket for that account.
- **I-K4** — Access tokens are signed JWTs, never encrypted, valid for 5 minutes, and carry the
  configured issuer and audience. Refresh tokens are reference tokens, redeemable once, and expire
  8 hours after the sign-in that started the chain, whatever the number of refreshes. After a reset,
  no refresh token issued before it is honoured.
- **I-K5** — A signing key is in the published key set before any token is signed with it. It stays
  published until every access token it can have signed has expired.
- **I-K6** — Neither the issuer database nor a backup holds a private key or an authenticator key
  in clear. The database protects them with the host's key ring, and a backup protects them with a
  passphrase.
- **I-K7** — Beyond the protocol's own claims, tokens carry `sub` and `name` only. The issuer holds
  no profile, role or permission.
- **I-K8** — Only registered clients may use the issuer, and they must use the authorization code
  flow with PKCE S256 (plus refresh). Redirect URIs must match exactly, except that a native
  client's loopback redirect may use any port (RFC 8252 §7.3). There are no client secrets, no
  implicit flow, and no password or client-credentials grant.
- **I-K9** — Composing the issuer changes no other route's authentication. The host's default
  schemes stay as they were, and a bearer-protected route behaves identically with or without the
  issuer.
- **I-I22** (Identity, amended) — A provider configured with `KeySource: Host` never fetches over
  the network. It is invalid together with `SigningKeys` or `Discovery`. If no `IBearerKeySource`
  is registered for the provider's name, the host fails at composition with a named configuration
  error.

## Public surface

### Abstractions and Identity (C#, amended)

The interface lives in Abstractions, a framework package, so that Identity reads it and the Issuer
module implements it without either module referencing the other (I-C7).

```csharp
namespace SubZeroDev.Platform.Abstractions;

/// Supplies a bearer provider's verification keys from inside the host.
public interface IBearerKeySource
{
    /// The bearer provider name this source serves (Platform:Identity:Bearer:<name>).
    string Provider { get; }

    /// The current verification key set, as a JWKS document. Public keys only.
    ValueTask<string> GetKeySetAsync(CancellationToken cancellationToken);
}
```

Configuration gains `Platform:Identity:Bearer:<name>:KeySource`. Its only value is `Host`. The
setting is exclusive with `SigningKeys` and `Discovery`, and `KeyRefreshInterval` applies to it as
it does to discovery. The key-set health check reports a host source the same way it reports a
discovery provider.

### Issuer (C#)

```csharp
namespace SubZeroDev.Platform.Issuer;

public static class IssuerExtensions
{
    /// Takes the issuer module. Settings are read from Platform:Issuer.
    public static IServiceCollection AddPlatformIssuer(this IServiceCollection services);

    /// Maps /connect/*, /account/* and /.well-known/*. Map before any catch-all route.
    public static IEndpointRouteBuilder MapPlatformIssuer(this IEndpointRouteBuilder endpoints);
}

/// The local administrator's operations. Opens the data directory directly; the host need not run,
/// except where a method says otherwise.
public sealed class IssuerAdministration : IAsyncDisposable
{
    public static Task<IssuerAdministration> OpenAsync(IssuerLocation location, CancellationToken cancellationToken);

    public Task<EnrolmentLink> EnrolAsync(string name, CancellationToken cancellationToken);
    public Task<EnrolmentLink> ResetAsync(string name, CancellationToken cancellationToken);
    public Task<IReadOnlyList<IssuerAccount>> ListAsync(CancellationToken cancellationToken);
    public Task<KeyRotation> RotateKeysAsync(CancellationToken cancellationToken);
    public Task BackupAsync(string file, string passphrase, CancellationToken cancellationToken);
    /// The host must be stopped.
    public Task RestoreAsync(string file, string passphrase, CancellationToken cancellationToken);
}

public sealed record IssuerLocation(string DataDirectory, Uri Issuer);
public sealed record EnrolmentLink(Uri Link, DateTimeOffset Expires);
public sealed record IssuerAccount(string Name, string Subject, bool Enrolled, DateTimeOffset? LockedOutUntil);
public sealed record KeyRotation(string NewKeyId, DateTimeOffset Activates, string? RetiringKeyId);

public sealed class IssuerAdministrationException : Exception
{
    public IssuerAdministrationError Error { get; }
}

public enum IssuerAdministrationError
{
    AccountExists, NoSuchAccount, InvalidName, WrongPassphrase, NotABackup, HostRunning, DataDirectoryMissing,
}
```

### Configuration (`Platform:Issuer:`)

| Key | Meaning |
|---|---|
| `Issuer` | The public `https` origin tokens name as `iss`. Required; must be absolute https. |
| `DataDirectory` | Where the database and key ring live. Required. |
| `Audience` | The single `aud` access tokens carry. Required. |
| `BearerProvider` | The bearer provider name the host key source serves. Required. |
| `KeyProtectionCertificate` | The SHA-1 thumbprint of a certificate with a private key in `LocalMachine\My`. Optional. When set, the key ring is protected by it, not by the current user's DPAPI, so every account that can use the private key opens the same ring. Spaces and case are ignored. A certificate that is missing, or whose key the account cannot use, fails start-up and names the thumbprint. |
| `Clients:<clientId>:Kind` | `Browser` or `Native`. |
| `Clients:<clientId>:RedirectUris:<n>` | Exact URIs. A `Native` client registers loopback URIs without a port. |
| `Clients:<clientId>:PostLogoutRedirectUris:<n>` | Exact URIs. |

The lifetimes are fixed, not settings. Access tokens last 5 minutes, refresh tokens and the issuer
session 8 hours, and enrolment tickets 15 minutes. These are the owner's answers. A setting that
could loosen them would be a second, unreviewed place to decide them.

### HTTP

| Route | Purpose |
|---|---|
| `GET /.well-known/openid-configuration` | Discovery. |
| `GET /.well-known/jwks` | The published key set. |
| `GET,POST /connect/authorize` | Authorization endpoint. |
| `POST /connect/token` | Token endpoint: `authorization_code`, `refresh_token`. |
| `POST /connect/revoke` | Refresh-token revocation. |
| `GET,POST /connect/endsession` | End-session. |
| `GET,POST /account/sign-in` | Password step, then the TOTP step. |
| `GET,POST /account/enrol` | Ticket redemption: password plus authenticator. |

The pages are server-rendered HTML forms with antiforgery tokens, a restrictive Content Security
Policy, and no script.

## Persisted schemas

The issuer database is EF Core–migrated. Its migrations are the schema's copy. Only the parts
specific to the issuer are listed here:

- **Signing keys**: id (the `kid`), use (`sig` or `enc`), algorithm, protected private key,
  `created`, `activates` and `retires`.
- **Enrolment tickets**: SHA-256 of the ticket, the account id and the expiry.
- **Backup file**: a SQLite database with a `backup` table holding the format version, PBKDF2 salt,
  iteration count and a passphrase check tag. Every protected column holds an AES-256-GCM envelope
  instead of a Data Protection payload.

## Error semantics

- **Browser-facing pages** never say which of name, password or code was wrong. They show one
  "sign-in failed" message, and lockout counts each failure. A locked-out account sees the same
  message. Its unlock time is visible only to `ListAsync`.
- **Enrolment links** that are expired, used or unknown all show "this link is no longer valid; ask
  the administrator for a new one".
- **Protocol errors** at `/connect/*` are OAuth error responses, as the RFCs define them.
- **Administration** throws `IssuerAdministrationException` with one of the named errors. Nothing it
  rejects changes state:
  - `RestoreAsync` with a wrong passphrase, a file that is not a backup, or a running host leaves
    the data directory untouched;
  - `EnrolAsync` for an existing name changes nothing.
- **A key ring that cannot unprotect** a stored key fails the host's readiness with a named reason.
  The host never silently mints new keys over unreadable ones. The cause is a database copied
  without a backup; the remedy is to restore from a backup.

## Unresolved

None.
