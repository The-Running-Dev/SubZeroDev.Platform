# Academy realm — plan

**Status:** Stage A (code) is built in `workloads/identity-provider`. Nothing is configured or
deployed, and merging this file authorizes no further stage.

## Goal and fixed architecture

A third realm, `academy`, on the identity provider at `id.subzerodev.com`, for the Trading Academy.

- Its identities are its own, shared with neither `members` nor `operators`. Invitation only, with a
  passkey and recovery codes, as `members`.
- Its own invitation service instance, running the existing code, with its own credentials, journal,
  network and daily quota.
- `members` and `operators` keep their behavior. Images stay pinned by digest.

## What the source shows today

| Fact | Source |
| --- | --- |
| `configure` without `--realm` configures every realm, and any setting not given takes a test value. Only a missing SMTP password is refused, per realm, after earlier realms have changed. | [`cli.ts`](../workloads/identity-provider/src/cli.ts), [`realm.ts`](../workloads/identity-provider/src/realm.ts) |
| `check` compares client scopes only in a realm that defines its own, compares mappers only for the game audience, and ignores clients the file does not name. | [`realm.ts`](../workloads/identity-provider/src/realm.ts) |
| The service loads `members` by name. A status request and an answer read a journal record without checking its instance, realm or kind. | [`invites.ts`](../workloads/identity-provider/src/invites.ts), [`invite-service.ts`](../workloads/identity-provider/src/invite-service.ts) |
| Journal records already hold `instance`, `realm` and `kind`. | [`journal.ts`](../workloads/identity-provider/src/journal.ts) |
| The service's health check is `/livez`, which needs neither Keycloak nor a valid secret. | [`compose.yaml`](../deploy/identity-provider/compose.yaml) |
| The backup dumps the whole Keycloak database. | same |
| The recorder and restore take a realm (`KC_REALM`), but the record's window table has no realm column. Only `members` has a recorder client. The workload is not deployed. | [`identity-restore`](../workloads/identity-restore/README.md), [`store.ts`](../workloads/identity-restore/src/store.ts) |
| Adventures joins `identity-invites` as an external network and reads the caller secret from this stack's state. | `docker-compose.yml`, `deploy/main.tf` in SubZeroDev.Adventures at `b6da213` |

## F1 — Production configuration fails closed

- **Test target:** `KC_BASE_URL` unset, or a loopback host on port 8180, the compose default that local
  work, CI and the restore rehearsal use. There, `configure` behaves as today, for all three realms.
- **Every other target is production**, including the console's SSH tunnel on port 18080. There,
  `configure` needs `--realm NAME` or `--all-realms`.
- In production every placeholder a selected realm uses must come from `IDP_*`, non-empty. The only
  exceptions are listed in the realm file as `productionDefaults`: `GAME_CLI_REDIRECT`,
  `EVENTS_EXPIRATION` and `ADMIN_EVENTS_EXPIRATION`, which production leaves at their defaults today.
- All selected realms are loaded and validated, the SMTP password included, before the first request
  that changes anything.
- Limit: a tunnel to production bound to local port 8180 would count as a test target. The README says
  not to do that.
- Update the deployment README (admin sessions, first apply, restore) to name the realm in every
  command, and check that each `*-session.json` supplies every required setting of its realm.
  `end-sessions` without `--realm` skips, and reports, a realm that does not exist yet.

## F2 — The service and its journal are bound to one realm

- `INVITE_REALM` accepts `members` and `academy` only. Absent means `members`. `operators`, an empty
  value and anything else stop the process.
- One check, used wherever a record is loaded for the service (start, retry, status, resend and the
  answer after an error): `instance` is the configured Keycloak, `realm` is the service's realm, `kind`
  is `invite`. A record that fails is refused and nothing is sent.
- At start the service reads its journal and refuses to run if any record fails that check.
- The request key still maps to one operation through the existing key file, and the address
  fingerprint still refuses the same key with another address. Journal format, fingerprints, uncertain
  outcomes and explicit resend are unchanged.
- `instance` is the same URL for both services, so `realm` is what separates them. Separate volumes
  stay, as a second barrier.
- No new API operation: no delete, disable, reset or administration.

## F3 — The Academy token and client boundary

`realm/academy.json` follows `members.json` for realm settings, keys, events, user profile and required
actions, with flows `academy-browser` and `academy-browser-credential`.

| Client | Exact configuration |
| --- | --- |
| `academy` | Confidential, standard flow only, PKCE S256, one redirect `${ACADEMY_REDIRECT}`, no web origins, no implicit flow, no password grant, no service account, no consent, default scopes `basic`, optional scopes none, no mappers. |
| `invite-service` | Confidential, service account only, no redirect, no scopes, no mappers. Exactly `manage-users`, `query-groups`, `query-users` and `view-users` of the academy realm's `realm-management`. |

Keycloak's built-in clients (`account`, `account-console`, `admin-cli`, `broker`, `realm-management`,
`security-admin-console`) stay as Keycloak makes them. The list is confirmed against the pinned image.

`check` gains a strict mode that only `academy.json` turns on, so the other realms are judged as today.
It reports: an application client other than these two and the built-ins; any difference in default or
optional scopes or in mappers on either; a changed mapper set on the `basic` scope; a redirect or grant
difference; and, on the service account, any client or realm role beyond the four and the realm's
default role, or a default role that reaches `realm-management`.

## Configuration values

| Placeholder | Production value |
| --- | --- |
| `ACADEMY_REDIRECT` | The Academy's callback on `https://academy.subzerodev.com`. The path is not fixed yet, and Stage B cannot run without it. |
| `ACADEMY_EMAIL_BRAND` | `SubZeroDev Trading Academy`, in the setup email, the sender's name, the sign-in pages and the passkey prompt |
| `ACADEMY_EMAIL_HOME_URL` | `https://academy.subzerodev.com/` |
| `WEBAUTHN_RP_ID`, `SMTP_*` | Shared with `members` |

## F4 — Staged rollout, with no placeholder secret

The service needs a secret that exists only after the realm does. So the deployment change merges after
the realm is configured, and no placeholder is ever used.

**Stage A — code.** Pull request A: the realm file, `REALMS`, F1 to F3, readiness, tests and documents.
No compose, OpenTofu or proxy change, so no apply differs. After merge, `container.yml` publishes the
invite image; record its digest and run it against a disposable Keycloak with `INVITE_REALM=academy`.

**Stage B — configure, in an authorized admin session.** A new `academy-session.json`:

1. Opens the route with the ordinary `apply -var admin_route=<label>`.
2. Runs `configure --realm academy` with production values, which ends with `check`.
3. Reads both client secrets. `invite-service` goes into the var-file as
   `academy_invite_client_secret`. `academy` goes to a file outside the repository for the Academy's
   deployment.
4. Closes with `apply` and verifies that the hostname no longer answers, also when a step failed.

The members `invite_client_secret` is not read, written or passed. The realm is not public: the proxy
still answers `404` for `/realms/academy/`.

**Stage C — deploy.** Pull request C, merged only after Stage B and applied right after the merge:

- Service `invites-academy` in `compose.yaml`: the recorded digest, `INVITE_REALM=academy`, its own
  secrets, limit and `invites-academy` volume, `/readyz` as health check, no `depends_on` from any
  existing service.
- Networks `identity-invites-academy` (internal, named, for the service and the Academy's API only)
  and `admin-academy` (internal, the service and Keycloak only), so the two invitation services cannot
  reach each other.
- OpenTofu: `random_password.academy_invite_api`, a sensitive output `academy_invite_api_secret`, and
  `academy_invite_client_secret` with no default.
- Proxy `location ^~ /realms/academy/`.

Then verify: `check` for `academy` in a new session; discovery
answers with the academy issuer; `/readyz` is healthy; from inside the service's container, one
authorized invitation for the owner's own address; the owner enrols a passkey and signs in. The owner's
subject then becomes the Academy's `ACCESS_REQUEST_OWNER`.

**Stage D — restore protection.** Build and deploy the record store and the academy recorder (F5).
The Academy's request intake stays off, and only the owner is invited, until this is verified.

**Liveness and readiness.** `/livez` says the process runs. New `/readyz` obtains a token with the client
secret and makes one read in its own realm; it fails on a wrong or placeholder secret or missing roles,
and reveals only ready or not. The members service keeps its current image and health check.

**Interruption.**

| Stopped after | State | Resume |
| --- | --- | --- |
| Stage A | Nothing live differs. | Stage B. |
| B, route opened | Admin route exposed. | Close it first: plain `apply`, check the hostname. |
| B, partial `configure` | Realm partly configured, not public. | Run the session again. |
| B, one secret stored | Realm complete. | Run again; secrets are read, not replaced. |
| C, merged and not applied | Any apply without the var-file entry refuses. | Finish Stage B's step 3, apply. |
| C, apply failed or service not ready | Intake closed. Existing services untouched or restarted. | Fix and apply again. |

Rerunning changes no client secret, signing key or other realm; a test proves it. It does put back any
console change to a setting `academy.json` names.

## F5 — Restore and revoked access

A restore brings back deleted and disabled identities, removed credentials, used recovery codes, old
sessions and old client secrets, in every realm.

**Decided: extend the existing recorder to `academy`, before anyone but the owner is invited,** matching the rule already written for `members`
([deployment README](../deploy/identity-provider/README.md)). It needs:

- An `identity-recorder` client in `academy.json` (the one permitted third client).
- A second recorder instance with `KC_REALM=academy` and **its own record schema**. Sharing a schema
  would let one realm's covered windows vouch for the other's.
- One restore run per realm, with `--member-clients academy` for this one.
- The record store and recorder deployment, which do not exist yet for any realm.

**Until that coverage is verified,** when only the owner has an account, a restore follows this
procedure:

1. Before Keycloak is reachable, keep the proxy and tunnel stopped. Restore the database, start
   Keycloak, and in an admin session disable `academy`. Stop `invites-academy`.
2. `end-sessions --realm academy`, then `check --realm academy`, and compare both client secrets with
   the stored ones.
3. Review every restored account against the Academy's records of who has access and which subjects it
   revoked. Delete what should not exist. An account that cannot be confirmed stays disabled.
4. `reset --realm academy` for each account that remains. This removes restored passkeys and codes. It
   does **not** prove that deleted identities stay removed; step 3 does, only as far as its records go.
5. Wait 24 hours after the last link sent before the backup was restored, since a restore does not end
   unused links. Then enable `academy` and start the service.

The invitation journal is not rolled back. A key may then report an account the restored database lacks;
the owner takes a new access request for that person.

**The Academy's own revocation** (Trading Academy PR 5) refuses a deleted account's issuer and subject
and is restored with the Academy's data, so a resurrected identity still cannot enter. It covers only
Academy account deletion. Platform's invitation API cannot delete or revoke. Before a returning person
is invited again, the operator deletes the old identity through Keycloak's admin API in an admin session
(`DELETE /admin/realms/academy/users/{id}`); this is a manual step to be written up and tried.

## F6 — Existing services and rollback

**Before pull request C is applied, record:**

- `check` passing for `members` and `operators`; their client lists and settings, without secrets.
- A digest of each existing client secret, to compare afterwards without printing one.
- Running image digests, and the volumes `identity-provider_postgres` and `identity-provider_invites`.
- A `plan` with no pending changes, and then C's plan showing an update in place: no replacement of the
  stack, state or a volume.
- A verified backup: a fresh encrypted copy, decrypted by the owner, its sha256 matched, and restored
  into a disposable database.

**Interruption to expect:** Keycloak joins a network and the proxy's configuration changes, so both
restart. Sign-in for every realm is unavailable meanwhile; past redeploys of this stack took about 2 to
5 minutes. Pick the time with that in mind.

**Afterwards:** both existing realms pass `check`; secret digests match; Adventures sign-in and one
invitation resend work; an `operators` client authenticates; the members service is healthy, and stays
so with `invites-academy` stopped.

**Rollback:** revert pull request C and apply, which removes the service, networks and route. Disable
the realm; do not delete it. Keep the database, the `invites-academy` volume and the var-file entry. Do
not run `down -v`, and do not run `configure` for `academy` while it is meant to stay disabled, since
the file enables it. Reverting A leaves the realm in the database, unmanaged.

## Tests and acceptance

All against a real Keycloak unless marked. CI on this documentation change verifies none of them.

| Area | Accepted when |
| --- | --- |
| F1 | In production mode, a missing `ACADEMY_REDIRECT` or other required value changes no realm. Unqualified production `configure` is refused. A test target still configures three realms. `--realm members` leaves `academy` unchanged; `--realm academy` leaves `members` and `operators` unchanged. Every session file satisfies the validation. |
| F2 | Without `INVITE_REALM`, behavior is as before. An academy service creates academy accounts only. `operators` and invalid values are refused. A foreign-realm or foreign-instance record is refused at start and on load. The same key in the two journals does not interfere. Exhausting the academy limit leaves the members limit. Each service refuses the other's caller secret; neither client secret works in the other realm. Existing fault and concurrency tests pass for every realm. |
| F3 | A real passkey sign-in with `openid` only yields the right issuer, audience, signature and subject, with no email in either token. Requests for `email`, `profile` or `offline_access` are refused. Injected mapper, default scope, optional scope, extra client and extra role are each reported by `check`. `members` and `operators` identities are refused by the academy client, and the reverse. The academy service token is refused by the other realms' admin API. |
| F4 | A wrong or placeholder secret fails `/readyz` while `/livez` passes. Stage B run twice changes no secret or key. An interrupted run completes on rerun. |
| F5 | With synthetic accounts: after restore, a deleted, a disabled and a reset identity end in the recorded state, and one realm's coverage cannot satisfy the other's. The manual procedure for the period before coverage is rehearsed. |
| F6 | The full identity-provider suite passes. Members and operators checks pass before and after. With the academy service failing, members invitations work. |
| Image and deployment | The published image runs with and without `INVITE_REALM`. `docker compose config`, `tofu fmt -check` and `tofu validate` pass. Rollback is exercised on a disposable stack, volumes intact. |

## Cross-repository work

| Where | What |
| --- | --- |
| Trading Academy | Attach only its API to the external network `identity-invites-academy`, as Adventures does. Read `academy_invite_api_secret` from this stack's state; hold `OIDC_CLIENT_SECRET`. Set issuer `https://id.subzerodev.com/realms/academy`, client `academy`, `PLATFORM_INVITES_URL=http://identity-invites-academy:8080`. Fix the callback path. Keep intake off until Stage C is verified. |
| SubZeroDev.Infra | Nothing new: an external network and a sensitive value are used already. |
| Adventures | No change. |

## Decisions

Settled: the realm, invite-only passkeys and recovery codes, the separate service instance, and the
Academy's own session limits (30 days idle, 90 maximum, approved in Trading Academy).

Approved by the owner on 2026-12-31 ("Use the recommended values"):

| Question | Decision | Applies at |
| --- | --- | --- |
| Keycloak session policy | As `members` | Stage A |
| Invitations in 24 hours | 20, counted apart from `members` | Stage C |
| Email sender | The existing `no-reply@id-mail.subzerodev.com` | Stage B |
| Name in the sender line and setup email | `SubZeroDev Trading Academy` | Stage B |
| Restore protection | Extend the recorder to `academy` | Before anyone but the owner is invited |

These approve the values. They do not authorize merging this file or starting any stage.
