# SubZeroDev.Platform.Issuer

An OAuth 2.0 / OpenID Connect issuer that runs inside a SubZeroDev Platform host. It serves sign-in
for a few named accounts: each one signs in with a password and an authenticator code (TOTP). The
host's own bearer validator gets the issuer's keys in process, so nothing else needs to run and no
network call is made.

It is built on OpenIddict and ASP.NET Core Identity, with EF Core and SQLite. None of their types
appear in this package's public API, so a consumer can later move to another issuer by changing
configuration, not code.

## Compose it

```csharp
builder.Services.AddPlatformIssuer();   // reads Platform:Issuer
// ...
app.MapPlatformIssuer();                // /connect/*, /account/*, /.well-known/*; map before any catch-all
```

Point the host's bearer provider at the issuer with `Platform:Identity:Bearer:<name>:KeySource` set
to `Host`, and set `Platform:Issuer:BearerProvider` to the same `<name>`.

## Configure it (`Platform:Issuer:`)

| Key | Meaning |
|---|---|
| `Issuer` | The public `https` origin that tokens name as `iss`. Required. |
| `DataDirectory` | An absolute path holding the database (`issuer.db`) and key ring (`keys/`). Required. |
| `Audience` | The single `aud` that access tokens carry. Required. |
| `BearerProvider` | The bearer provider name that the in-process key source serves. Required. |
| `KeyProtectionCertificate` | Optional SHA-1 thumbprint of a certificate with a private key in `LocalMachine\My`. When set, it protects the key ring in place of the current user's DPAPI, so a service account and an administrator open the same ring. Give `IssuerLocation` the same thumbprint. A ring created under DPAPI does not switch in place: back it up and restore it. |
| `Clients:<clientId>:Kind` | `Browser` or `Native`. |
| `Clients:<clientId>:RedirectUris:<n>` | Exact URIs. A `Native` client registers `http://127.0.0.1/...` or `http://[::1]/...` with no port, and may then use any port at sign-in (RFC 8252 §7.3). |
| `Clients:<clientId>:PostLogoutRedirectUris:<n>` | Exact URIs. |

Every client is public and uses the authorization code flow with PKCE S256, plus refresh. There are
no client secrets, no implicit flow, and no password or client-credentials grant.

The lifetimes are fixed:

| What | Lifetime |
|---|---|
| Access token | 5 minutes (a signed JWT carrying `sub` and `name`) |
| Refresh token and session | 8 hours from sign-in, whatever the number of refreshes |
| Enrolment link | 15 minutes; it can be used once |

## Administer it

`IssuerAdministration` opens the data directory directly. A host's command line wraps it:

```csharp
await using var admin = await IssuerAdministration.OpenAsync(
    new IssuerLocation(dataDirectory, new Uri("https://files.example/")), cancellationToken);

var link = await admin.EnrolAsync("alice", cancellationToken);  // the person sets a password and TOTP at link.Link
await admin.ResetAsync("alice", cancellationToken);             // a new link; every session ends
await admin.RotateKeysAsync(cancellationToken);                 // the host picks the new key up without a restart
await admin.BackupAsync("issuer.bak", passphrase, cancellationToken);
await admin.RestoreAsync("issuer.bak", passphrase, cancellationToken);  // the host must be stopped
```

A failure throws `IssuerAdministrationException`, and its `Error` names the reason.

A backup covers the accounts, clients and keys. The passphrase protects it, so it can be restored
onto another machine with another key ring. On Windows the key ring is protected with DPAPI for the
current user. Elsewhere only file permissions protect it.
