# game-api deployment (OpenTofu)

Platform's edge in `Terminate` mode in front of game-service, at `game-api.subzerodev.com`, through
`modules/app` of SubZeroDev.Infra. Two Portainer Git stacks:

- `game-api` (`compose.yaml`): the edge and game-service. Every deploy pins both images, built from one
  commit, and redeploys only this stack.
- `game-api-platform` (`compose.platform.yaml`): Postgres and the tunnel connector, which deploys never
  restart. It creates the `game-api-ingress` and `game-api-data` networks; `game-api-data` is internal.

This root also creates the tunnel route and DNS record for `game-api.subzerodev.com`, generates
`POSTGRES_PASSWORD` once (shared with the platform stack), and writes the repository variable
`DEPLOY_GAME_API_ENABLED`, which turns on the `deploy-game-api` job. The `production` environment and
`INFRA_DISPATCH_APP_CLIENT_ID` and `INFRA_DISPATCH_APP_KEY` belong to `deploy/adventures-edge`: **apply that root first.**

Run everything through `./deploy/tofu.ps1 game-api <command>`.

## Live since 2026-12-01

The issuer is the Keycloak `members` realm at `https://id.subzerodev.com/realms/members`, with the public
`game-cli` client ([`deploy/identity-provider`](../identity-provider/README.md), live since 2026-11-28).
R1's first part (split on 2026-11-30) was met first: the scheduled off-host backup, whose first copy the
owner decrypted, and the rehearsed owner-only restore
([`deploy/identity-provider`, "Backups"](../identity-provider/README.md#backups)).

The first apply was on 2026-12-01, with both images built from `9788dbe`. The same day, the two
synthetic members were invited and enrolled, and
[`workloads/game-service/scripts/live-smoke.ts`](../../workloads/game-service/scripts/live-smoke.ts)
passed every check ("After the first apply"). The edge and game-service both reported `9788dbe`. Member
B was refused A's session with `404 unknown_session`. game-service, reached directly, refused a request
with no assertion and one carrying A's token, each with `401 assertion_refused`. That meets S14.1–S14.4.

## Trusted proxy

The edge counts each anonymous caller against `GameEdge:AbuseLimits` by address. Behind the tunnel every
connection comes from `game-api-tunnel`, so the edge trusts that one address (`GameEdge:TrustedProxies`)
and counts the visitor's address that Cloudflare appends to `X-Forwarded-For`. This is the
`adventures-edge` arrangement ([its README, "Trusted proxy"](../adventures-edge/README.md#trusted-proxy)):

- `game-api-ingress`, created by the platform stack: subnet `10.213.82.0/28`, with dynamic addresses
  limited to `10.213.82.0/29`.
- `game-api-tunnel` joins it at `10.213.82.10`, the address the edge trusts. Docker never assigns that
  address dynamically.
- The tunnel is on no other network, so its route `http://game-edge:8080` can only be reached from the
  trusted address.

## Keys

Two kinds, neither ever in the repository:

- **The handoff key.** The edge signs a short-lived assertion for game-service with a P-256 private key;
  game-service verifies it with the public half. In SubZeroDev.Infra, run once:

  ```powershell
  ./tools/New-SigningKey.ps1 -App game-api
  ```

  It backs up `game-api-signing-key.pem` and `game-api-verification-key.pem` and sets
  `secrets.GAME_API_SIGNING_KEY_PEM_B64` in the var-file. Add the public half to `env` by hand, as
  `GAME_API_VERIFICATION_KEY_PEM_B64`: the base64 of the whole `game-api-verification-key.pem` file.
- **The issuer's signing keys.** `GAME_API_TOKEN_JWKS` is the realm's JWKS, pinned: the edge fetches nothing
  from the issuer. Take it from `https://id.subzerodev.com/realms/members/protocol/openid-connect/certs`,
  which `npm run cli -- jwks` in `workloads/identity-provider` prints during an admin session. Rotating a
  realm key means adding it here and applying before the realm signs with it
  ([`workloads/identity-provider`, "Rotating the members signing key"](../../workloads/identity-provider/README.md#rotating-the-members-signing-key)).
  `GAME_API_OPERATORS_TOKEN_JWKS` is the operators realm's, from
  `https://id.subzerodev.com/realms/operators/protocol/openid-connect/certs`: the edge accepts the owner's
  token under `GAME_API_OWNER_ISSUER`, for the same `GAME_API_TOKEN_AUDIENCE`.

## The var-file

`$HOME\.subzerodev\game-api.tfvars.json` (or the path in `PLATFORM_GAME_API_TFVARS`):

```json
{
  "initial_images": {
    "game_edge": "ghcr.io/the-running-dev/platform-game-edge@sha256:<64 hex>",
    "game_service": "ghcr.io/the-running-dev/platform-game-service@sha256:<64 hex>"
  },
  "env": {
    "GAME_API_HANDOFF_ISSUER": "<the edge's assertion issuer>",
    "GAME_API_HANDOFF_AUDIENCE": "<game-service's audience>",
    "GAME_API_HANDOFF_KEY_ID": "<key id: letters, digits, dot, underscore or hyphen>",
    "GAME_API_TOKEN_ISSUER": "https://id.subzerodev.com/realms/members",
    "GAME_API_TOKEN_JWKS": "<the realm's JWKS JSON, as one string>",
    "GAME_API_TOKEN_AUDIENCE": "https://game-api.subzerodev.com/",
    "GAME_API_VERIFICATION_KEY_PEM_B64": "<base64 of game-api-verification-key.pem>",
    "GAME_API_DEFAULT_PACKS_LIVE": "25",
    "GAME_API_DEFAULT_SESSIONS_PER_MONTH": "300",
    "GAME_API_OWNER_ISSUER": "https://id.subzerodev.com/realms/operators",
    "GAME_API_OWNER_SUBJECT": "<the owner's subject in the operators realm>",
    "GAME_API_OPERATORS_TOKEN_JWKS": "<the operators realm's JWKS JSON, as one string>"
  },
  "secrets": {
    "GAME_API_SIGNING_KEY_PEM_B64": "<written by New-SigningKey.ps1>"
  }
}
```

`GAME_API_TOKEN_AUDIENCE` must equal the identity provider's `IDP_GAME_AUDIENCE`
([`deploy/identity-provider`, "Admin sessions"](../identity-provider/README.md#admin-sessions)); a token
whose audience differs is refused. `GAME_API_DEFAULT_PACKS_LIVE` and `GAME_API_DEFAULT_SESSIONS_PER_MONTH`
are the per-account limits game-service applies where no override is stored; `GAME_API_OWNER_ISSUER` and
`GAME_API_OWNER_SUBJECT` name the catalogue owner. None has a default: game-service stops at startup naming
a missing one. `GAME_API_HANDOFF_LIFETIME` (default `00:00:30`) is optional in `env`. So is the scheduled
content import (G4 S11), as a set: `GAME_API_IMPORT_SOURCE` names it, `GAME_API_IMPORT_MANIFEST_URL` is the
manifest's https address and `GAME_API_IMPORT_INTERVAL_SECONDS` how often it is checked; with no source
there is no import, and a source without both of the others stops game-service at startup naming the
missing one. Both `initial_images` come from one
`main` run of `.github/workflows/container.yml` (the `edge` and `service` jobs' digests); they are used only
when the stacks are created. The plan refuses a missing value, a tag in place of a digest, and a key id that
could name a path.

Credentials are the same User-scope variables as `deploy/adventures-edge`, without `TF_VAR_dispatch_app_client_id` and `DISPATCH_APP_KEY_PATH`.

## First apply

1. `deploy/adventures-edge` is applied, and SubZeroDev.Infra's `modules/app` is at `v2.8.0`. Nothing on
   the host already uses `10.213.82.0/28` (`docker network ls`, then `docker network inspect`). Docker
   refuses an overlapping network, so a clash fails the apply; it does not shadow anything. Choosing
   another subnet means changing it in `compose.platform.yaml` and the trusted address in `compose.yaml`.
2. `./deploy/tofu.ps1 game-api plan`, then `apply`. The platform stack comes up first, then `game-api`.
   game-service migrates its schema on start; on a cold host it may restart until Postgres is ready.
3. `GET https://game-api.subzerodev.com/health/deployed` answers `200` with the commit of the initial
   images; then work through "Verifying a deployment" in `workloads/game-edge/README.md`. A second `plan`
   shows no changes.

## After the first apply

`workloads/game-service/scripts/live-smoke.ts` checks S14.2–S14.4 against the live stacks with two
synthetic members, each a software passkey the owner keeps outside the repository
([`workloads/identity-provider`, "Tests"](../../workloads/identity-provider/README.md#tests)). It
reports the edge's revision and game-service's, and passes only if:

- both run the same commit;
- member A starts a game, acts on it and reads it back through the edge;
- member B is refused A's session with `404 unknown_session`;
- game-service, reached directly on its own network, refuses a request with no assertion and a request
  carrying A's member token, each with `401 assertion_refused`.

Once, in an admin session ([`deploy/identity-provider`](../identity-provider/README.md#admin-sessions)),
invite two members to addresses the owner reads. In `workloads/identity-provider`:

```powershell
npm run cli -- invite USERNAME --email ADDRESS --state DIR
```

```powershell
node tests/support/smoke-member.ts enrol --link LINK --username USERNAME --store FILE
```

Then, after any deploy, in `workloads/game-service`:

```powershell
npx tsx scripts/live-smoke.ts --member-a FILE_A --member-b FILE_B --docker-host ssh://USER@HOST
```

`--docker-host` is the Docker host the stacks run on: the direct requests come from a throwaway
container on game-service's network, started from game-service's own image. The check prints a JSON
report with no token in it and exits non-zero on any failure. Each run leaves one game under member A.
The two members are the owner's and count for nothing else: whether they change when R1's recorder is
due is not settled (`design/g3/90-decisions.md`, 2026-12-01).

State is in R2 at `apps/subzerodev-platform-game-api.tfstate`.

## Deploys

A push to `main` builds and pushes both images, then `deploy-game-api` starts the Infra deploy workflow with
both digests in one request. Infra checks each image's revision label, redeploys `game-api` with both and
waits until `/health/deployed` reports that commit. It needs the `images` input of ActionTemplates'
`infra-deploy` action, which is on its `main` but in no release yet; the workflow pins that commit.

## One instance

G4 runs exactly one game-service process per catalogue (`design/g4/30-slices.md`, S3). Activation, the
live snapshot and the import schedule are process state, so two processes over one database would
run two activation lanes. On start game-service takes a Postgres advisory lock keyed by its schema,
on a connection of its own, before it migrates or serves.

- **An overlap.** A second process started while the first still holds the lock does not listen and
  does not report ready. It keeps asking for `GAME_SERVICE_INSTANCE_LOCK_WAIT_MS` (default 30000),
  then exits non-zero with `InstanceLockNotAcquired`; `restart: unless-stopped` starts it again. If
  the first process exits inside that wait, the second takes the lock and serves. Compose's default
  redeploy stops the old container before it starts the new one, so a deploy waits on nothing.
- **A lost lock.** If the lock's connection drops (Postgres restarted, the backend terminated),
  every campaign is paused: starts answer `503 content_paused`, `list-campaigns` is empty and
  `/readyz` reports `instance_lock_lost`. Sessions already running keep their state. The process asks
  for the lock again with backoff (5 s, doubling to 60 s); once it holds it, a catalogue reload makes
  every campaign live again without a restart.

Do not scale `game-service` past one replica.
