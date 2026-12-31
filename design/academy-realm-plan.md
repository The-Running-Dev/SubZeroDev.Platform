# Academy realm — plan

**Status:** Plan only, for review. Nothing here is built, configured or deployed.

## Goal

A third realm, `academy`, on the identity provider at `id.subzerodev.com`, for the Academy at
`academy.subzerodev.com`. Its accounts are its own: none is shared with `members` or `operators`, and
there is no self-registration. A person asks the Academy for access, its owner approves, and the Academy
asks an invitation service to create the account and email the setup link.

## What exists today

- [`realm.ts`](../workloads/identity-provider/src/realm.ts) knows two realms, `members` and `operators`.
- [`invites.ts`](../workloads/identity-provider/src/invites.ts) loads `members` by name. The service class
  behind it already takes any realm definition.
- [`compose.yaml`](../deploy/identity-provider/compose.yaml) proxies the two realms by path, runs one
  `invites` service, and pins its image by digest.
- The backup dumps the whole Keycloak database, so a new realm is included.
- The [identity-restore recorder](../workloads/identity-restore/README.md) covers `members` only.

## Change 1: realm and service code

1. `realm/academy.json`, following `members.json` for realm settings, signing keys, events, user profile,
   required actions and browser flow (aliases `academy-browser`, `academy-browser-credential`). It has two
   clients only:
   - `academy`: confidential, standard flow, PKCE S256, no consent, no offline session,
     `defaultClientScopes: ["basic"]`, redirect `${ACADEMY_REDIRECT}`. No audience mapper: the Academy
     reads the ID token and calls no API with an access token.
   - `invite-service`: as in `members.json`, with the same service-account roles.
2. New placeholders where a value differs by realm: `ACADEMY_REDIRECT`, `ACADEMY_EMAIL_BRAND`,
   `ACADEMY_EMAIL_HOME_URL`. The relying-party ID, mail server and event expiries stay shared, as today.
3. Add `academy` to `REALMS`. `configure`, `check`, `jwks`, `invite`, `reset`, `resend`, `resume` and
   `end-sessions` then accept it.
4. `invites.ts` reads `INVITE_REALM`, default `members`, and refuses a name that is not a realm.
5. `deploy/identity-provider/compose.yaml`: add `location ^~ /realms/academy/` to the proxy, and name the
   third realm wherever the two are listed.
6. READMEs for the workload and the deployment, and one decision-log entry.

**Hazard:** once `academy` is in `REALMS`, a `configure` without `--realm` also creates it, with test
values unless the `IDP_ACADEMY_*` settings are given. Every production session names its realm; this
must stay true.

Done when:

- `npm run typecheck` and `npm test` pass against a Keycloak configured with all three realms, including
  the suites that run once per entry in `REALMS`.
- A test shows an invited `academy` account signs in through the `academy` client on the `academy`
  issuer with `openid` only, and no email claim reaches the token.
- A test shows a `members` account cannot sign in to `academy`, and the reverse.
- An invitation service started with `INVITE_REALM=academy` creates accounts in `academy` only; a test
  without the setting shows `members` behaves as before.

## Change 2: deployment, after change 1's images are published

The `invites` image is pinned by digest and the current one ignores `INVITE_REALM`, so the service cannot
be added until change 1 is merged and `container.yml` has published.

1. A second service, `invites-academy`: the new digest, `INVITE_REALM=academy`, its own
   `INVITE_CLIENT_SECRET`, `INVITE_API_SECRET`, daily limit and journal volume, and its own internal
   network with the alias `identity-invites-academy`, plus an `admin`-side path to Keycloak.
2. `main.tf` and `variables.tf`: a generated `academy_invite_api` secret, its output, and
   `academy_invite_client_secret` with no default, like the members one.
3. An `academy-session.json`, like `invite-client-session.json`: configure `--realm academy` with the
   production settings, then read both client secrets (`invite-service` into the var-file, `academy` saved
   outside the repository for the Academy's deployment).
4. Existing session files that pass `invite_client_secret=pending` on first use need the matching
   treatment for the new variable.

## Rollout, by the owner or with their go-ahead

1. Merge change 1, wait for the images, merge change 2.
2. Run the admin session, which applies the stack and configures the realm.
3. Invite the owner: `npm run cli -- invite USERNAME --email ADDRESS --realm academy --state DIR`.
4. Give the Academy's deployment: issuer `https://id.subzerodev.com/realms/academy`, client id `academy`
   and its secret, the owner's subject, `http://identity-invites-academy:8080` and the invite secret.

Undo: remove the service and proxy location and disable the realm. No `members` or `operators` data is
touched by either change.

## Not yet known

- The callback path on `academy.subzerodev.com`. The Academy fixes it when it builds sign-in; it is a
  configure-time setting here.
- Whether the Academy's deployment module can join `identity-invites-academy`.

## Open questions for the owner

| Question | Proposed |
| --- | --- |
| Sign-in method for Academy accounts | Passkey or recovery code, as `members` |
| Session lifetimes | As `members` |
| Invitations allowed in 24 hours | 20, the current default |
| Setup email sender | The existing `no-reply@id-mail.subzerodev.com`, shown as `Academy` |
| Name in the setup email | `SubZeroDev Trading Academy` |
| Should the identity-restore recorder cover `academy`? | Not at first. Until it does, an account removed after a backup comes back on restore |

## For the reviewer

Attack this plan's boundaries between realms, the secrets and networks, the two-step rollout, failure
and restore behaviour, and anything missing. Findings only, against the files linked above.
