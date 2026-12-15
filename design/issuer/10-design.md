# Design — the bundled issuer

**Document status:** Design. Derived from [`00-brief.md`](00-brief.md). The decisions it rests on are
in [`90-decisions.md`](90-decisions.md); the signatures it names are in
[`20-contract.md`](20-contract.md).

## The bet

The design's biggest bet is that an OpenIddict server and ASP.NET Core Identity can be composed
**into a host that already serves a bearer-protected API** without the two touching. The issuer's
cookie sign-in, its own database and its own key ring live inside the host. Nothing changes the
host's default authentication scheme, and the existing bearer validator never learns where its keys
come from. If that holds, a FileManager install carries its own issuer with no extra process, and a
later move of the issuer into its own host is a configuration change for the consumer: discovery in
place of the host key source.

The second bet is that every credential the issuer holds survives a backup and restore onto another
machine. A per-user Windows install that loses its disk also loses the user's DPAPI master keys, so
a backup that only the old machine could read would protect nothing.

## Module boundaries

### `SubZeroDev.Platform.Issuer` (new package)

The package owns:

- the OAuth/OIDC server, its endpoints and sign-in pages;
- the issuer's database and its signing and encryption keys;
- the administration operations a host's command line wraps.

It depends on the framework packages only: Abstractions, Core and Hosting. It does not reference
Identity, because no module references another (I-C7). The host key source it implements is an
Abstractions interface, below. It takes three vendor dependencies:

- OpenIddict (server, ASP.NET Core host, EF Core stores);
- ASP.NET Core Identity on EF Core;
- QRCoder.

All of them stay behind the package's public surface (I-K1). This is the ADR-009 rule, "depend on
the protocol, not the vendor", applied to the issuing side. OpenIddict brings `Microsoft.IdentityModel`
with it. The issuer's own code names no IdentityModel type, so Identity remains the only package
whose code references those libraries (I-I12, as amended). A consumer that names an OpenIddict or
Identity type could not later move to another issuer without code changes.

### `SubZeroDev.Platform.Identity` (amended)

A bearer provider gains a third way to find its keys: **from the host**. A provider configured
`KeySource: Host` asks a registered `IBearerKeySource` (an Abstractions interface) for its key set, as a JWKS document, on the
same refresh schedule discovery uses. It uses no network.

The amendment exists because self-discovery fails in-process:

- `KeyDiscoveryStartup` fetches before Kestrel listens. Against the host's own origin, every first
  fetch fails, and readiness stays Unhealthy until the next refresh.
- The fetch would also have to trust the host's own private certificate.

Fixed `SigningKeys` cannot roll over. The seam passes JWKS JSON, the protocol's own format, so no
IdentityModel type reaches the public surface (I-I12). The issuer is its first implementation.

### Consumer (FileManager)

FileManager composes the module, maps its endpoints, points its bearer provider at `KeySource: Host`,
and wraps the administration operations in `fmadmin issuer …`. Its slices live in FileManager's
design.

## Data model

All of the issuer's state lives in its **data directory**, which the host names:

- **The issuer database** is a SQLite file holding:
  - Identity's users, security stamps, lockout state and authenticator keys;
  - OpenIddict's applications, authorizations and tokens;
  - the issuer's own two tables: **signing keys** and **enrolment tickets**.
- **The key ring** is the ASP.NET Core Data Protection keys directory. It is protected with DPAPI
  (current user) on Windows, or by a machine certificate when `KeyProtectionCertificate` names one
  (service mode, where the host and the administration tools run as different accounts).
  Elsewhere only file permissions protect it, which is acceptable for tests and CI only.

### What is protected at rest, and why

| Item | Protection | Why |
|---|---|---|
| Signing and encryption private keys | Data Protection | A clear copy lets anyone mint tokens. |
| Authenticator (TOTP) keys | Data Protection | A clear copy removes the second factor. |
| Password hashes | Identity's PBKDF2 hash | Already one-way. |
| Enrolment tickets | SHA-256 of a 256-bit random token | The CLI never needs to read one back. |
| Refresh-token and authorization rows | OpenIddict (reference tokens, hashed) | A stolen database yields no usable token. |

Identity stores authenticator keys in clear. The package subclasses Identity's EF user store so that
it protects them on write and unprotects them on read.

### Enrolment tickets

An enrolment ticket is **not** an Identity token-provider token. Those are Data Protection payloads,
and the command line would then have to unlock the host's key ring merely to print a link. A ticket
is 32 random bytes, encoded base64url in the link. Only its SHA-256 is stored, with the account and
an expiry 15 minutes ahead. It is deleted on use, and every earlier ticket for the account is
deleted when a new one is issued (I-K3).

### Signing keys and rollover

There is one RSA 2048 signing key (RS256) and one encryption key at any time. A key row carries its
`created`, `activates` and `retires` instants.

- **Rotation** writes a new key that activates later by the *activation delay*. That delay is longer
  than any validator's key refresh interval, so every validator holds the key before a token is
  signed with it (I-K5).
- The old key stops signing at the new key's activation. It stays published until the longest token
  it can have signed has expired: the 5-minute access token plus clock tolerance.
- Rotation is automatic when the active key passes its age. It is also manual, through the
  administration API, so that the brief's rollover can be shown on demand.

The figures:

| Figure | Value | Why |
|---|---|---|
| Key age | 90 days from activation | Rotation by age, not by event. |
| Activation delay | 2 days | Longer than the host's 1-minute reload plus the longest bearer key refresh interval (1 day). |
| Clock tolerance | 5 minutes | The largest a bearer provider accepts. |
| Publication after replacement | 10 minutes | The 5-minute access token plus clock tolerance. |
| Host reload | 1 minute | Picks up a rotation written through the administration API, and each key's activation and retirement instant, without a restart. |

The published key set holds the waiting key, the active key, and each replaced key until its
publication ends. OpenIddict is given the active key to sign with and, to verify its own refresh
tokens, each replaced key for 8 hours after its retirement; a waiting key is in neither list. When
that list changes the host rebuilds OpenIddict's options, so the new key signs at its activation.
The key set is the issuer's own endpoint rather than OpenIddict's, so it can publish a key before
OpenIddict holds it. A stored key the host's key ring cannot unprotect fails start-up, or readiness
on a running host, with the reason; the host never writes a key beside one it cannot read.

Refresh tokens are **reference tokens**: their payload lives in the database. Rotating the
encryption key therefore never invalidates a live refresh token's row, and revocation is a row
update.

## Control flow

### 1. Enrolment

1. `fmadmin issuer enrol <name>` calls `EnrolAsync`. It creates the account with no password and no
   authenticator, writes a ticket, and prints `https://<origin>/account/enrol?ticket=…`.
2. The enrolment page checks the ticket. It shows:
   - a password form;
   - a fresh authenticator key, as a QR code and as text;
   - a code box.
3. On submit, the password is set, the authenticator key is stored, the code is verified, and two-
   factor is enabled. The ticket is deleted, and the security stamp changes. A wrong code or a
   rejected password changes nothing, and the ticket stays usable until it expires.
4. An account without both a password and a verified authenticator cannot sign in (I-K2).

### 2. Sign-in (code + PKCE)

1. A client sends the browser to `/connect/authorize`. OpenIddict validates:
   - the client;
   - the exact redirect URI (a native client's loopback port excepted, RFC 8252 §7.3);
   - PKCE S256 (I-K8).
2. With no issuer session, the browser goes to `/account/sign-in`.
3. The browser enters the password, then the TOTP code. Identity's `SignInManager` does both steps,
   and its lockout counts failures from either step.
4. A code already accepted in the same time step is refused.
5. The issuer's session cookie lasts 8 hours from sign-in and does not slide.
6. Back at `/connect/authorize`, the server issues an authorization code.
7. `/connect/token` exchanges the code for:
   - an access token: a signed JWT, never encrypted, lasting 5 minutes, with `aud` set to the
     configured audience;
   - an ID token;
   - if `offline_access` was asked for, a refresh token lasting 8 hours from sign-in.
8. The consumer's bearer provider validates the access token with keys from the host key source.
   The issuer adds `sub` and `name` and no other claims (I-K7).

| Native redirect | How |
|---|---|
| Registration | `http` to `127.0.0.1` or `[::1]`, with no port. Any other `Native` redirect fails start-up with `InvalidSetting` on its key. A host name, `localhost` included, is refused (RFC 8252 §8.3) |
| Matching | OpenIddict 7.10.1, for an application of type native: the requested URI may carry any port when the registered one has none, and scheme, host, path, query and fragment must still be equal |
| Browser clients | exact match, port included, also on a loopback host |

### 3. Refresh, sign-out and reset

- **Refresh.** A refresh token can be redeemed only once. Each new refresh token keeps the original
  expiry.
- **Sign-out.** `/connect/endsession` ends the issuer session. `/connect/revoke` lets a client revoke
  its refresh token.
- **Reset.** `ResetAsync` changes the security stamp, which ends the issuer session at its next
  validation. It revokes every authorization and token for the subject. It also removes the password
  and the authenticator, deletes earlier tickets, and issues a new one.

### 4. Backup and restore

- **Backup.** `BackupAsync(file, passphrase)` takes an online SQLite backup. Into the copy it
  re-protects each signing key, encryption key and authenticator key **under the passphrase**:
  AES-256-GCM, with the key derived by PBKDF2-SHA256 using a recorded iteration count and salt.
  The copy holds no Data Protection payload, so it is readable on any machine that has the
  passphrase.
- **Restore.** `RestoreAsync(file, passphrase)` runs with the host stopped. It checks the
  passphrase against an authentication tag, re-protects every secret under this machine's key
  ring, and atomically replaces the database.

A wrong passphrase changes nothing.

| What | How |
|---|---|
| Envelope | 12-byte nonce, 16-byte tag, ciphertext. The associated data names the row (`IssuerKeys:<id>`, `AuthenticatorKey:<user id>`), so an envelope moved to another row does not open |
| Passphrase check | an envelope of nothing, associated data `backup`, in the `backup` table |
| Key derivation | PBKDF2-SHA256, 600,000 iterations for a new backup, 16-byte salt; a restore uses the count the file records |
| Backup file | written as `<file>.partial`, journal mode DELETE and vacuumed so no freed page keeps a replaced payload, then moved into place |
| Host lock | `<data>/issuer.lock`, held open with no sharing by the running host from its first database access until it stops |
| Restore order | the file must be a backup (`NotABackup`), the passphrase must open it (`WrongPassphrase`), then the lock must be free (`HostRunning`); only then is anything written in the data directory |
| Replacement | the backup is copied to `issuer.db.restoring` beside the database, re-protected and vacuumed there, and moved over `issuer.db`; the host migrates it when it starts |

### 5. Start-up

The module's initialization:

1. applies pending issuer migrations (EF Core's migration lock serializes a concurrent CLI);
2. syncs the configured clients into OpenIddict's applications;
3. makes sure an active signing key and an active encryption key exist.

The host key source is registered at composition, so `KeyDiscoveryStartup`'s first fetch already
succeeds, and readiness has a key set before the listener opens. The module adds a readiness check:
the database opens, and an active key exists.

## Composition hazards and their answers

- **Default authentication scheme.**
  - `AddIdentity` would make Identity's cookie the default and break bearer routes. The module
    instead uses `AddIdentityCore` with the sign-in manager and registers its cookie schemes without
    touching the defaults (I-K9).
  - OpenIddict's server handler answers only its own endpoints.
- **Data Protection.** The module configures the host's Data Protection to persist in its key ring.
  A host that configures Data Protection itself must point it at the same ring. The module refuses
  to start if the key ring is somewhere else.
- **Routes.** Everything the issuer serves sits under `/connect/`, `/account/` and `/.well-known/`.
  A host with a catch-all route, such as FileManager's single-page-app fallback, must map the issuer
  first.

## Distribution

The package is released with Platform's packages, as `SubZeroDev.Platform.Issuer` 0.1.0. Identity
takes a minor version for the host key source. A release needs the owner's go-ahead.

The package carries its README, which `build/Test-PackageManifests.ps1` checks. Its public API is
the checked-in `src/SubZeroDev.Platform.Issuer/PublicAPI.txt`, so a change to that API shows in the
diff. The package workflow's `consume` job runs the issuer tests against the packed package. Those
tests drive the end-to-end through public types and members only, and a test reads their IL to
hold them to it.
