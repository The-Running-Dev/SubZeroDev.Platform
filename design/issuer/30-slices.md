# Slices — the bundled issuer

**Document status:** Slices. Derived from [`10-design.md`](10-design.md) and
[`20-contract.md`](20-contract.md). The contract is authoritative for every signature named below,
and **no slice may introduce one that is absent from it.**

This set runs alongside the root effort (G5). Its slice ids use the `K` prefix so that neither set's
`S<n>` can be mistaken for the other's. Its branches are `issuer/K<n>-…`, which keeps them out of
the root slice selector. Every slice is in this repository. FileManager's own slices compose the
result and live in FileManager's design.

**The ordering is the design's risk ordering.** The biggest bet is composition: an OpenIddict server
and Identity's cookie sign-in inside a host that already serves bearer routes, with the validator
taking its keys from the host.

- K1 is the seam that bet needs.
- K2 proves the bet with a password-only account, end to end.
- **K1 to K3 together are the brief's narrowest useful version**: a person enrolled by link signs in
  with password and TOTP, and the access token reaches a protected route.
- K4 to K7 add the brief's recovery, rollover, backup and native-client requirements.

Nothing is released until K7 is done. A release needs the owner's go-ahead.

## Decisions that must be taken before the slice that needs them starts

None. The owner's answers of 2026-12-12 settle every question the start condition asked
([`90-decisions.md`](90-decisions.md)).

## K1 — The bearer validator takes its keys from the host
Status: done
Delivers: `IBearerKeySource` and `Platform:Identity:Bearer:<name>:KeySource = Host` in Identity, refreshed on the discovery schedule; the I-I22 record.
Touches: `src/SubZeroDev.Platform.Identity` (settings, key discovery, health), its tests, the Identity public-API baseline and version.
Depends on: —
Acceptance:
- K1.1 A provider with `KeySource: Host` and a registered source validates a token signed by a key in the returned set and refuses a token signed by any other key.
- K1.2 The first key set is read before the listener opens: readiness is Healthy at first request without waiting for a refresh.
- K1.3 A key added to the source is accepted after the next refresh; a key removed is refused after it.
- K1.4 `KeySource: Host` with `SigningKeys` or `Discovery`, an unknown value, or no source registered under the provider's name each fail composition with a named configuration error.
- K1.5 A source that throws or returns a document that is not a public-key JWKS leaves the last good set in use and reports Degraded, exactly as a failed discovery fetch does.
- K1.6 No IdentityModel type appears in Identity's public surface (I-I12 test still passes, baseline updated).
Out of scope: anything about the issuer itself.

## K2 — A password account signs in through code + PKCE and reaches a protected route
Status: done
Delivers: the `SubZeroDev.Platform.Issuer` package with discovery, JWKS, authorize, token and end-session; the issuer database and migrations; a persisted signing key; the host key source; password sign-in page; `IssuerAdministration.OpenAsync`, `EnrolAsync` and `ListAsync`; the enrolment page setting a password; a test host that composes the issuer beside a bearer-protected route; the dependency decision.
Touches: new `src/SubZeroDev.Platform.Issuer`, new test host and tests under `tests/`, `Directory.Packages.props`, the solution, the packages workflow if it lists packages.
Depends on: K1
Acceptance:
- K2.1 In the test host, an account enrolled by `EnrolAsync` sets its password through the link, signs in through `/connect/authorize` with PKCE S256, and the access token from `/connect/token` reaches the protected route.
- K2.2 The same route refuses a token whose audience differs and a request with no token; an authorize request without PKCE, with an unregistered client, or with an unregistered redirect URI is refused (I-K8).
- K2.3 The access token is a JWS (not a JWE), lasts 5 minutes, and carries `iss`, `aud`, `sub` and `name` and no other non-protocol claim (I-K4, I-K7).
- K2.4 The same bearer route behaves identically in a host that does not compose the issuer, and the host's default authentication schemes are unchanged (I-K9).
- K2.5 The signing key survives a host restart (same `kid`), and the stored private key is a Data Protection payload, not clear text.
- K2.6 An enrolment link is refused after use, after 15 minutes, and after a second `EnrolAsync`-issued ticket for the account replaces it; refused links all show the same page (I-K3).
- K2.7 The issuer package's public surface names no OpenIddict, Identity, EF Core or QRCoder type (I-K1).
Out of scope: TOTP (K3), refresh tokens (K4), rollover (K5), backup (K6), native loopback (K7).

## K3 — Every account signs in with password and TOTP
Status: done
Delivers: authenticator enrolment (QR code and text key) on the enrolment page, the TOTP sign-in step, authenticator keys protected at rest, lockout across both steps, refusal of a reused code.
Touches: `src/SubZeroDev.Platform.Issuer`, its tests.
Depends on: K2
Acceptance:
- K3.1 Enrolment is incomplete until a code from the new authenticator verifies; a password alone never completes it, and the ticket remains usable until expiry after a wrong code.
- K3.2 Sign-in requires the password and then a current code; no token is issued for an account without a verified authenticator (I-K2).
- K3.3 Five failures across either step lock the account for 15 minutes; a locked account sees the same failure message as a wrong password.
- K3.4 A code already accepted in its time step is refused.
- K3.5 The authenticator key in the database is a Data Protection payload (I-K6).
Out of scope: recovery codes; the administrator's reset is the recovery path (K4).

## K4 — Refresh tokens last 8 hours, and a reset ends every session
Status: done
Delivers: `offline_access` with reference refresh tokens, fixed 8-hour expiry, the revocation endpoint, the 8-hour issuer session, `ResetAsync`.
Touches: `src/SubZeroDev.Platform.Issuer`, its tests.
Depends on: K3
Acceptance:
- K4.1 A refresh token is redeemable once; each new refresh token keeps the original expiry, and none is honoured 8 hours after sign-in (I-K4).
- K4.2 After `ResetAsync`, the account's earlier refresh tokens are refused, its issuer session no longer authorizes, earlier enrolment links are refused, and the new link re-enrols password and authenticator.
- K4.3 `/connect/revoke` makes a refresh token unusable; `/connect/endsession` ends the issuer session.
- K4.4 The issuer session cookie lasts 8 hours from sign-in and does not slide.
Out of scope: access tokens already issued, which run out within 5 minutes by design.

## K5 — Signing keys roll over without a restart
Status: done
Delivers: automatic rotation by key age, `RotateKeysAsync`, prepublication by the activation delay, retirement after the longest token's expiry.
Touches: `src/SubZeroDev.Platform.Issuer`, its tests.
Depends on: K2
Acceptance:
- K5.1 After `RotateKeysAsync`, the new key is in `/.well-known/jwks` and in the host key source before any token is signed with it (I-K5).
- K5.2 A token signed with the old key keeps validating until it expires; after the retirement instant the old key is no longer published.
- K5.3 A running host starts signing with the new key at its activation without a restart, and the validator accepts those tokens.
- K5.4 A host whose key ring cannot unprotect the stored keys is not ready and names the reason; it does not generate replacement keys.
Out of scope: algorithm agility beyond RS256.

## K6 — Backup and restore carry every account to another machine
Status: done
Delivers: `BackupAsync` and `RestoreAsync` with passphrase envelopes; a data-directory lock that tells a restore the host is running.
Touches: `src/SubZeroDev.Platform.Issuer`, its tests.
Depends on: K4, K5
Acceptance:
- K6.1 A backup taken from a running host, restored into a fresh data directory with a **different key ring**, signs the existing account in with its existing password and authenticator, and a token signed before the backup still validates within its lifetime.
- K6.2 The backup file contains no Data Protection payload and no private or authenticator key in clear (I-K6).
- K6.3 A wrong passphrase, a file that is not a backup, or a running host each refuse with the named error and leave the data directory byte-identical.
Out of scope: scheduling backups, or where the file is kept.

## K7 — A native app signs in through a loopback redirect
Status: done
Delivers: `Native` client registration with port-free loopback redirect URIs; the package readied for release (README, public-API baseline, version 0.1.0).
Touches: `src/SubZeroDev.Platform.Issuer`, its tests, its README.
Depends on: K2
Acceptance:
- K7.1 A `Native` client registered with `http://127.0.0.1/callback/` completes code + PKCE with a redirect on any port of `127.0.0.1`, and is refused for a non-loopback host or a different path.
- K7.2 A `Browser` client's redirect URI still requires an exact match, port included.
- K7.3 The package packs with its README, and the test host's end-to-end runs through the packed package's public surface only.
Out of scope: publishing the release (owner go-ahead).

## K8 — A machine certificate protects the key ring
Status: done
Delivers: an optional `KeyProtectionCertificate` setting and `IssuerLocation` member, so a service account and an administrator open one key ring.
Touches: `src/SubZeroDev.Platform.Issuer`, its tests, its README.
Depends on: K6
Acceptance:
- K8.1 A ring protected by a certificate opens for every holder of that certificate, and not without it.
- K8.2 The thumbprint is normalised, a blank one means no certificate, and a bad one is a named configuration error.
- K8.3 A certificate the machine does not hold is refused by name, by the host and by the administration tools.
- K8.4 The issuer's own purpose protects and unprotects under a certificate ring.
- K8.5 With no certificate configured, behaviour is unchanged.
Out of scope: switching an existing ring in place (backup and restore does it); publishing the release (owner go-ahead).
