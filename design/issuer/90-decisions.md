# Decision log — the bundled issuer

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future
session relitigates the same choice.

## Open

None.

### 2026-12-16 — A machine certificate can protect the key ring, for service mode

Context: FileManager's service mode runs the host as `NT SERVICE\SubZeroDev.FileManager` and the
administration tools as an administrator. Each account's DPAPI master key is its own, so neither
can read what the other wrote. FileManager FM-49 chose a certificate used only for this.
Proved before the change, on a Windows 11 VM with a throwaway Data Protection ring (not this
package): an administrator creates a ring under a non-exportable `LocalMachine\My` certificate; the
virtual service account and an ordinary local user, each granted read on the certificate's key, open
it; an account with no grant is refused with "Keyset does not exist". The same ring under DPAPI
could not be opened by a second account.
Chosen: an optional `Platform:Issuer:KeyProtectionCertificate` (a thumbprint) and
`IssuerLocation.KeyProtectionCertificate`. With one, the ring is protected with
`ProtectKeysWithCertificate`, and the package reads the key before it starts, so a missing
certificate or a key the account cannot use fails at once and names the thumbprint. Without one,
behaviour is unchanged, so existing installs keep working.
Rejected:
- **Machine-scope DPAPI.** Already rejected above: any local process reads it.
- **A password-protected PFX beside the ring.** The password has to live somewhere both accounts
  read, which is the same problem again.
- **Switching a ring in place.** A DPAPI ring and a certificate ring are different key
  encryptions of the same keys. Moving between them goes through backup and restore, which already
  re-protects every secret.
Reversibility: cheap. The setting is optional and the ring format is Data Protection's own.

### 2026-12-12 — The host key source lives in Abstractions, and the issuer carries IdentityModel only transitively

Context: K2 found two conflicts between the design and accepted invariants.
- The design had the Issuer package reference Identity so that it could implement
  `IBearerKeySource`. I-C7 says no module references another module, and `PackageGraphTests`
  enforces it.
- OpenIddict's server depends on `Microsoft.IdentityModel` 8.23.0, the version Identity pins. I-I12
  said those libraries are "referenced by Identity and by nothing else".
The owner answered both on 2026-12-12.
Chosen:
- `IBearerKeySource` moves to `SubZeroDev.Platform.Abstractions`, unchanged except for its
  namespace. Identity reads it and the Issuer implements it, and I-C7 holds unchanged. Nothing had
  been released, so no consumer breaks.
- I-I12 is reworded: Identity is the only package **whose code** references `Microsoft.IdentityModel`.
  The Issuer may carry the libraries transitively through OpenIddict, but it names none of their
  types in code or on its surface. It uses certificate-based keys, so it needs none. The existing
  direct-reference test and the public-surface test enforce exactly this. No test changes.
Rejected:
- **Exempting the Issuer → Identity edge from I-C7.** It weakens an accepted invariant for every
  later module that wants the same exception.
- **A public key-set type in the Issuer, adapted by each consumer.** It adds a signature to the
  contract and glue code to every consumer.
- **Making the Issuer a second direct owner of IdentityModel.** Containment would be wider, and
  both packages would have to move IdentityModel versions together.
Reversibility: cheap. It is a namespace and a sentence.

### 2026-12-12 — Backups re-protect every secret under a passphrase, so they restore on any machine

Context: the brief requires that a restore keep the existing users' passwords and authenticators.
At rest, the issuer protects its private keys and authenticator keys with Data Protection, using
DPAPI for the current user on Windows. A per-user install that loses its disk also loses that user's
DPAPI master keys. A backup that copied the protected payloads could then only be read on the
machine that had just been lost.
Chosen: the backup is an online SQLite copy. In it, every protected secret is replaced by an
AES-256-GCM envelope under a key derived from a passphrase given at backup time, using PBKDF2-SHA256
with a recorded salt and iteration count. Restore reverses this with the passphrase and re-protects
everything under the new machine's key ring. A key ring that cannot read the database's keys fails
readiness and names the reason. It never mints replacements, because doing so would silently sign
everyone out and orphan their authenticators.
Rejected:
- **Copying the database and key ring as they are.** The copy is useless after a disk loss, which
  is the case a backup exists for.
- **A clear-text backup** that the operator must store safely. One misplaced file then yields every
  signing key and second factor.
- **Machine-scope DPAPI.** It still dies with the machine, and any local process could read the
  ring.
- **Regenerating keys on restore and asking every user to re-enrol their authenticator.** It meets
  "backup and restore" in name only.
Reversibility: cheap while there is no backup in the field. After that, the format carries a
version.

### 2026-12-12 — Enrolment tickets are random, hashed rows, not Identity token-provider tokens

Context: `fmadmin issuer enrol` runs in its own process and must print a one-time, 15-minute link.
Identity's token providers produce Data Protection payloads. The command line would then have to
unlock the host's key ring merely to issue a link. Making such a token single-use also relies on
the security stamp changing.
Chosen: a ticket is 32 random bytes in the link. Only its SHA-256, the account and the expiry are
stored. The ticket is deleted on use, and issuing a new ticket deletes the account's earlier ones.
Issuing one needs only the database.
Rejected:
- **`DataProtectorTokenProvider`**, which couples the command line to the key ring.
- **A ticket stored in clear**, so that a copy of the database could redeem a pending link.
Reversibility: cheap.

### 2026-12-12 — The in-process validator takes its keys from the host, not by discovery

Context: FileManager validates tokens with Platform's bearer provider. The issuer now runs in the
same host. Discovery is fetched in `KeyDiscoveryStartup` before Kestrel listens. Against the host's
own origin, that first fetch always fails, and readiness stays Unhealthy until the next refresh.
The fetch would also have to trust the host's own private certificate. Fixed `SigningKeys` cannot
roll over.
Chosen: Identity gains a provider-neutral host key source. `KeySource: Host` asks a registered
`IBearerKeySource` for a JWKS document on the discovery schedule, with no network, and the issuer
implements it (contract I-I22). The seam passes JWKS JSON, the protocol's format, so no IdentityModel
type reaches Identity's public surface (I-I12). A consumer that later moves the issuer into its own
host changes configuration from `KeySource: Host` to `Discovery`, and changes no code.
Rejected:
- **Self-discovery with a longer first refresh or a retry-until-listening loop.** It still starts
  Unhealthy, and it still needs the host to trust itself over HTTPS.
- **Fixed `SigningKeys` written by the issuer at start.** Rollover would need a restart, against
  the brief.
- **The issuer validating its own tokens through a second authentication scheme.** That would be a
  second validator beside ADR-009's seam, with its own audience and lifetime rules to drift.
Reversibility: cheap. It is one additive setting value and one interface.

### 2026-12-12 — OpenIddict, ASP.NET Core Identity on EF Core SQLite and QRCoder are the issuer's dependencies

Context: "No new dependencies without a decision-log entry naming the alternatives rejected."
2026-12-03 fixed the shape as ASP.NET Core Identity + OpenIddict. This entry records the versions
and the dependencies that shape implies, and confines them to the new package.
Chosen:
- **OpenIddict 7.x** (Apache-2.0): server, ASP.NET Core host and EF Core stores.
- **Microsoft.AspNetCore.Identity.EntityFrameworkCore** and **Microsoft.EntityFrameworkCore.Sqlite**,
  on the 10.0 line that matches the framework.
- **QRCoder 1.9.x** (MIT, no dependencies), used for an SVG QR code on the enrolment page.

EF Core is used only for the issuer's own database file and never touches Platform persistence.
Every one of these types stays behind the package's public surface (I-K1).
Rejected:
- **Duende IdentityServer.** Its commercial licence fits poorly in a product that ships its issuer.
- **A hand-built OAuth server.** It is a security surface with no maintainer but us.
- **Bundling Keycloak.** A Java runtime cannot go in a per-user desktop install.
- **Hand-written ADO stores** for Identity and the four OpenIddict stores, to avoid EF Core. That
  is about 150 store methods to write and keep correct, against Platform's raw-ADO convention,
  which here buys nothing.
- **Sharing `platform.db` and Platform migrations.** It would mix two migration authorities in one
  file.
- **The Identity UI package.** It brings a Razor class library, Bootstrap and email-centred flows
  the brief rules out.
- **A JavaScript QR library.** The pages carry no script.
- **Showing only the text key.** It is error-prone to type, though it stays as the fallback.
Reversibility: moderate. The public surface names none of them, so a replacement stays inside the
package. The database schema would need migrating.

### 2026-12-12 — The issuer's set lives in `design/issuer/`, beside the root effort, with `K` slices

Context: the root `design/` holds the active effort. G5's brief took it the same day (#483). The
issuer is a separate effort with its own owner answers. The root slice selector reads only
`design/30-slices.md` and `slice/` branches.
Chosen: a complete five-document set in `design/issuer/`, with unit records anchored there. Slice
ids are `K1`–`K7` and invariants `I-K<n>`, where `K` is a letter no other sequence uses. Branches are
`issuer/K<n>-…`. When the set completes, it stays where it is, already archived by its location.
Rejected:
- **Queueing behind G5.** It delays a named consumer for an unrelated effort.
- **Planning every slice in FileManager.** That would put a Platform package's contract in a
  product's repository, against single ownership.
- **Reusing `S<n>` ids.** "S3" would then mean two things in one repository.
Reversibility: cheap. It is a folder and a prefix.

### 2026-12-12 — FileManager is the bundled issuer's first consumer, and the issuer runs as a module in its host

Context: [`../g3/90-decisions.md`](../g3/90-decisions.md) (2026-12-03) parked the issuer until a
named consumer described its installer, operators, persistence, endpoints, first sign-in and
recovery. On 2026-12-12 the owner named FileManager and answered each question:
- a per-user Velopack install;
- its own operators, fewer than ten;
- SQLite;
- the host's own private HTTPS origin;
- a local CLI enrolment link valid for 15 minutes, with password and TOTP for every account;
- recovery by CLI reset, 5-minute access tokens and 8-hour refresh tokens.
Chosen: build it. The code lives in Platform as `SubZeroDev.Platform.Issuer` and is released with
Platform's packages. It runs **as a module in the consumer's host**, on the host's origin under
`/connect/*`: one port, one certificate and one install. This amends 2026-12-03's "separately
deployable host or workload". The rest of that entry's shape stands:
- ADR-009's seam;
- `IdentityAccountsModule` mapping issuer plus subject;
- one credential authority per installation;
- the bounded two-issuer migration.
FileManager records its own reversal of FM-30's "custom identity provider" non-goal in its
decisions.
**Extraction guard:** the package has one consumer today. It is placed in Platform anyway, because
2026-12-03 already sited the issuer there as identity infrastructure, and the guard's second
consumer is foreseeable: FileManager service mode, or any .NET product that must ship its issuer.
Rejected:
- **A separately deployable host.** That means a second process, port and certificate per desktop
  install, which the owner declined.
- **Code in FileManager.** Identity infrastructure would then live in a product, against single
  ownership, and a second consumer would have to extract it.
Reversibility: moderate. Moving to a separate host is a configuration change for the consumer,
from `KeySource: Host` to `Discovery`, plus a new host project.
