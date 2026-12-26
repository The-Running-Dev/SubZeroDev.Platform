# The hosted Game Engine service

A JSON wire over one engine session store (G1), plus the .NET edge that fronts it. This
document is the fresh-clone story: everything here is a command that can be copied and run,
proven by CI running the same commands (`.github/workflows/build.yml`, `game-service` job).

## Prerequisites

- Node.js >= 24
- .NET SDK 10.0.x

## Install

```bash
cd workloads/game-service
npm install
```

## Start the workload

```bash
cd workloads/game-service
HANDOFF_KEYS="$(mktemp -d)"
openssl ecparam -name prime256v1 -genkey -noout | openssl ec -pubout -out "$HANDOFF_KEYS/local.pem"
GAME_SERVICE_PORT=8080 \
GAME_SERVICE_HANDOFF_KEYS_DIR="$HANDOFF_KEYS" \
GAME_SERVICE_HANDOFF_ISSUER=game-edge.local \
GAME_SERVICE_HANDOFF_AUDIENCE=game-service.local \
GAME_SERVICE_DEFAULT_PACKS_LIVE=25 \
GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH=300 \
GAME_SERVICE_OWNER_ISSUER=https://operators.local \
GAME_SERVICE_OWNER_SUBJECT=local-owner \
  npm start
```

The four catalogue settings (G4) have no default: started without one, the workload exits before
listening and names it. The two limits apply to every account with no stored override; the owner
principal is the one account that may act on the whole catalogue. `GAME_SERVICE_UPLOAD_MAX_BYTES`
(default `4194304`) caps a `POST /account/packs` body, which is refused with `413 pack_too_large`
before it is parsed.

The scheduled content import (G4 S11) is optional. `GAME_SERVICE_IMPORT_SOURCE` names the source,
`GAME_SERVICE_IMPORT_MANIFEST_URL` is its manifest's address (https only) and
`GAME_SERVICE_IMPORT_INTERVAL_SECONDS` (an integer, at least 1) how often it is checked; the first
run starts once the catalogue is booted. Each campaign in the manifest is published as the owner
with source `import`, through the same validation and limits an upload meets, and only files on
the manifest's own origin are fetched. With no source there is no import; an address or interval
without a source, or a source without both, stops the workload at startup naming the setting.

Listens on `127.0.0.1:8080` by default (`GAME_SERVICE_HOST` overrides the host; an unset host
is loopback). `Ctrl+C` (`SIGINT`/`SIGTERM`) triggers a graceful shutdown. Liveness is
`GET /livez`; readiness, which only turns healthy once the surface is built and the listener is
bound, is `GET /readyz`.

Every other request must carry a `SubZeroDev-Principal-Assertion` header: an ES256 compact JWS
the edge signs, verified against the public keys in `GAME_SERVICE_HANDOFF_KEYS_DIR` (one P-256
`<key id>.pem` per key; several are accepted, for rotation) and the configured issuer and audience.
A request without one, or with one that does not verify, answers `401` with code
`assertion_refused`; the refusal's reason is logged, never returned. No setting turns the check
off: started without a key, the workload exits before listening and names
`GAME_SERVICE_HANDOFF_KEYS_DIR`. `GAME_SERVICE_HANDOFF_CLOCK_TOLERANCE_SECONDS` (default `30`)
and `GAME_SERVICE_HANDOFF_MAX_LIFETIME_SECONDS` (default `60`) bound an assertion's timing. The
command above discards the private key, so only the probes answer; the proof harnesses mint their
own test-key assertions.

A second trust set, the authoring service's, is optional: `GAME_SERVICE_AUTHORING_KEYS_DIR`,
`GAME_SERVICE_AUTHORING_ISSUER` and `GAME_SERVICE_AUTHORING_AUDIENCE`, all three or none. In a container, `GAME_SERVICE_AUTHORING_VERIFICATION_KEY_PEM_B64` and `GAME_SERVICE_AUTHORING_KEY_ID` write the key and set the directory. It may
share no key, key id or issuer with the edge's set, or the workload exits before listening. An
assertion it verifies must name the served tenant, and every route but `POST /authoring/check`,
`/authoring/publish` and `/authoring/publication` answers it as unrouted
([the design](../../design/ai-authoring/10-design.md)). `GAME_SERVICE_CHECK_URL` points those at the
check workload.

The edge has two credential modes, and `GameEdge:CredentialMode` must name one. In `PassThrough` it
signs nothing, so an operation request sent through it is refused the same way and only its health
probes work end to end. In `Terminate` it authenticates the caller's bearer token against an
issuer's pinned keys and signs the assertion for the workload (below).

## The check workload

`npm run start:check` runs the playability check for AI authoring
([the design](../../design/ai-authoring/10-design.md)) as its own process, from the same image. It
takes `POST /check` and `GET /livez` on `127.0.0.1:8081`, holds no database or key, and verifies no
caller, so its deployment must let only game-service reach it. Its settings and their defaults are
in `src/check-main.ts`.

## Member routes (G5)

Every one takes a verified principal assertion, as above, and acts on the caller alone. None is a
game operation or an MCP tool.

| Route | Does |
|---|---|
| `PUT /account/sharing-code` | The caller's own code, issued on the first call. A publisher names members by it |
| `POST /account/packs`, `PUT /account/packs/{packId}/versions/{version}` | Publish; the second also sets visibility |
| `PUT /account/packs/{packId}/visibility` | `public`, `unlisted`, `private`, or `shared` with sharing codes |
| `PUT`, `DELETE /account/packs/{packId}/pin` | Hold a version as current; return to the latest |
| `PUT /account/packs/{packId}/versions/{version}/deprecation` | Label a version; it stays playable |
| `GET /account/packs` | The caller's own packs and versions |
| `GET /account/usage` | Live packs and this month's starts against their limits |
| `GET /account/catalogue/packs?q=`, `.../campaigns?q=` | Browse and title-search what the caller may play |
| `POST /account/packs/{packId}/reports` | Report a pack the caller can see |

## Build and start the edge

From the repository root, with the workload already running:

```bash
dotnet build workloads/game-edge/SubZeroDev.Platform.GameEdge --configuration Release

cd workloads/game-edge/SubZeroDev.Platform.GameEdge/bin/Release/net10.0
GameEdge__WorkloadBaseAddress=http://127.0.0.1:8080 \
GameEdge__CredentialMode=PassThrough \
ASPNETCORE_URLS=http://127.0.0.1:5080 \
ASPNETCORE_ENVIRONMENT=Production \
  dotnet SubZeroDev.Platform.GameEdge.dll
```

For a signed-in player, start the edge in `Terminate` mode under the `AuthenticatedTransport`
composition profile (`Platform:CompositionProfile`). `GameEdge:Handoff` carries the `Issuer`,
`Audience`, `KeyId`, `SigningKeyPath` (a P-256 private key in PEM) and `Lifetime` (at least one
second) the workload verifies with, and `Platform:Identity:Bearer:game` pins the token issuer's
`Issuer`, `SigningKeys` (a JWKS document, never fetched), `Audiences` and `Algorithms`. A missing,
unreadable or contradictory setting stops the edge before it listens and names the setting; the
profile refuses persistence, durable audit and account management on the edge. The proof is
`npx vitest run tests/s3-edge.test.ts`, which runs the built edge, the workload and the compose
PostgreSQL together.

Run from the built DLL's own directory, not the repository root — ASP.NET resolves
`appsettings.json` against the process's working directory, and `ForwardTimeout` and
`ReadinessTimeout`'s defaults live only there.

Liveness is `GET /health/live` and never touches the workload; readiness is `GET /health/ready`
and probes the workload's own `/readyz` — so a workload that is alive but unable to serve (its
store unreachable) makes the edge report not-ready too. With the workload stopped, the edge stays
up: liveness still answers `200`, readiness answers `503` naming the failed check.

A route listed under `GameEdge:StreamingRoutes` is relayed as the workload writes it, so a
workload that dies after its headers leaves the caller an incomplete response while the access log
still shows `200`. Watch the edge's own record of it instead: one `Warning` with event id `1101`
(`EdgeStreamAborted`) in category `SubZeroDev.Platform.GameEdge`, naming the configured prefix and
the correlation id, and one count on `subzerodev.edge.stream.aborts` on meter `SubZeroDev.Platform`,
tagged `route` and `code` — chart and alert on that counter, not on status codes. A caller who
leaves mid-stream raises neither. Neither carries the request's path or query, but the framework's
own request and outbound-call records do at `Information`; if a query can carry a token, raise
`Microsoft.AspNetCore.Hosting.Diagnostics` and `System.Net.Http.HttpClient` above `Information`
under `Logging:LogLevel`.

## Run the replay against each

From `workloads/game-service`, with dependencies installed (no server needs to be started by
hand first — each of these spawns and tears down its own workload, and, for the second, its own
edge in front of it):

```bash
npx vitest run tests/replay.test.ts       # Stage 1 -- runInProcess vs. the workload, over HTTP
npx vitest run tests/replay-edge.test.ts  # Stage 2 -- the same replay, addressed at the edge
```

Both compare against the committed golden transcript (`tests/fixtures/golden-transcript.json`)
byte for byte, and Stage 1 also compares the hosted run's shutdown dump against the in-process
run's snapshot, blob for blob. Neither test's replay commands take a target address as an
external input — the harness starts what it needs and reports the same pass/fail a hand-run
session against the two manually-started processes above would.

## Provision the durable store and bring the schema to head

Everything below this point needs a real PostgreSQL database — the committed compose file
provisions one, pinned to `UTF8` encoding and an explicit initdb locale, and starts nothing else
(S3.15). `npm run migrate` is the fresh-clone entry point for `migrateToHead` (`20-contract.md`,
"Migrations — workload") — the same call every proof below makes for its own schema, run here
against the default (`public`) one for an operator's own use:

```bash
cd workloads/game-service
docker compose up -d
npm run migrate
```

Run twice in a row, the second run is a no-op (S3.16). `GAME_SERVICE_DB_SCHEMA` targets a schema
other than `public`; `GAME_SERVICE_DB_CONNECTION_STRING` overrides the connection string the
compose file's own defaults resolve to.

**Upgrading a G2 store deletes its rows.** The G3 migration irreversibly deletes every pre-G3
session, save and profile: rows written before players had owners cannot be attributed to one
(`design/g3/20-contract.md`, invariant 128). Back up the schema first if those rows matter; rolling
the migration back does not restore them. The workload's own startup runs the same migration
(below), so starting a G3 workload against a G2 schema deletes them too (S9).

## Start the workload against the durable store

`npm run migrate` above is an operator's own explicit control over when a schema moves to head;
the workload does not need it run first. `GAME_SERVICE_STORAGE=durable` plus
`GAME_SERVICE_DB_CONNECTION_STRING` are enough — unlike `npm run migrate`'s own connection string,
this one has no default, so a durable start never connects to a database it was not explicitly
told about. The process brings its own schema to head before it reports ready, the same call the
command above makes, retried under a startup backoff if the database is not reachable yet (S12):

```bash
cd workloads/game-service
docker compose up -d
GAME_SERVICE_PORT=8080 \
GAME_SERVICE_HANDOFF_KEYS_DIR="$HANDOFF_KEYS" \
GAME_SERVICE_HANDOFF_ISSUER=game-edge.local \
GAME_SERVICE_HANDOFF_AUDIENCE=game-service.local \
GAME_SERVICE_DEFAULT_PACKS_LIVE=25 \
GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH=300 \
GAME_SERVICE_OWNER_ISSUER=https://operators.local \
GAME_SERVICE_OWNER_SUBJECT=local-owner \
GAME_SERVICE_STORAGE=durable \
GAME_SERVICE_DB_CONNECTION_STRING=postgresql://game_service:game_service@127.0.0.1:5432/game_service \
  npm start
```

`HANDOFF_KEYS` is the directory [Start the workload](#start-the-workload) created.

Missing `GAME_SERVICE_DB_CONNECTION_STRING` while `GAME_SERVICE_STORAGE=durable` is set fails
startup immediately, naming it — the process never degrades silently to the in-memory profile.
`GAME_SERVICE_DB_SCHEMA` targets a schema other than `public`. Readiness (`GET /readyz`) turns
healthy once the schema is at head and the store answers; started against an unreachable database
it stays live and not-ready, and becomes ready without a restart once the database is reachable.

## Run the one-instance contention proof

One process against the durable store, composed the same way `compose()`'s durable branch is
(S6): two players' simultaneous actions against one session stop silently overwriting each
other — exactly one succeeds, and the other is told plainly to re-read and decide.

From `workloads/game-service`, with dependencies installed and the store provisioned:

```bash
npx vitest run tests/contention-one-instance.test.ts
```

The test composes its own durable-backed instance against a fresh schema it creates and drops —
no server needs to be started by hand.

## Run the two-instance contention proof

Two copies of the workload against one shared PostgreSQL database — the way a real deployment
scales out — proving the same guarantee holds across processes as within one (S6): two players'
simultaneous actions against one session never both win.

From `workloads/game-service`, with dependencies installed:

```bash
docker compose up -d
npx vitest run tests/contention-two-instances.test.ts
```

The test spawns both instances itself, against a fresh schema it creates and drops — no server
needs to be started by hand, and the command takes no target address as an external input.

## Run the durable replay

The byte-identity proof G1 established, held to hold when the game is stored in a real database
instead of memory (S8): the same ten-step fixture, run once in-process and once against a freshly
created durable schema, produces byte-identical ordered blob sets and matches the committed
golden transcript.

From `workloads/game-service`, with dependencies installed and the store provisioned:

```bash
npx vitest run tests/durable-replay.test.ts
```

The test creates and drops its own schema and runs at the production lifecycle defaults, so no
step observes a session or save as expired mid-run.

## Run the port-conformance suite

The identical assertion set, run once against the workload's own map-backed in-memory
implementation and once against the durable store, so the durable store's conformance to
`SessionPersistence` and `ProfileStore` is checked rather than assumed (S9).

From `workloads/game-service`, with dependencies installed and the store provisioned:

```bash
npx vitest run tests/conformance.test.ts
```

Both targets pass the shared assertion set except `profiles.save`, the one method the suite
declares conformant conditionally rather than identically — the durable store's merge is
additive where the engine's in-memory one replaces, and what stands in for identical behaviour
there is a property asserted directly against the engine's own caller.

## Run the mixed-version adapter regressions

From `workloads/game-service`, with PostgreSQL provisioned:

```bash
npm ci
npx vitest run tests/mixed-version.test.ts tests/previous-release.test.ts
```

Each test uses one disposable schema and the real pre-upgrade and candidate adapters, with
separate pools. The old adapter, migrations and engine are pinned test fixtures;
[`tests/fixtures/pre-upgrade/README.md`](tests/fixtures/pre-upgrade/README.md) records their
provenance and regeneration. The tests cover shared profile/session/save data, initialization,
alternating writers, and old-code rollback with the upgraded schema retained. They also cover
revision drift between the original upgrade migration and its append-only correction.

The old profile decoder must read a normal new-adapter write without warnings; changing the
candidate to store profile format 3 prematurely makes that assertion fail. New-only formats and
kind state are outside the shared-payload guarantee. These are adapter and runtime checks against
PostgreSQL, not evidence that a production rolling deployment has been exercised.

`tests/previous-release.test.ts` is the same check one release back, and the one that moves: it
runs the previously vendored release's adapter and engine against the candidate's, from
[`tests/fixtures/previous-release/`](tests/fixtures/previous-release/README.md), and refuses to run
until that fixture is re-pinned for a new engine upgrade. The pre-upgrade fixture stays pinned for
#353's revision-drift and migration coverage.

## Run the Keycloak-through-edge proof

A member signs in to the real member realm with a passkey, and that token crosses the edge into
this workload (identity slice 2). The edge pins the realm's issuer, its published ES256 key set and
the game audience, the same settings it takes for the test issuer. The same member's `adventures`
token is refused at the edge, and the workload sees nothing of it.

Bring up and configure the identity provider first, as
[`workloads/identity-provider/README.md`](../identity-provider/README.md) describes, then, from
`workloads/game-service`, with the edge built and the store provisioned:

```bash
npx vitest run tests/keycloak-through-edge.test.ts
```

The tokens come from `workloads/identity-provider/tests/support/mint.ts`, run as a child process.
Without `KC_BOOTSTRAP_ADMIN_PASSWORD` the proof skips locally; under CI it fails instead. The
software authenticator proves the server side of the ceremony only, not real browsers or devices.

## Regenerate and publish the contract package

Nothing in this repository authors, edits or regenerates the contract (S3.15) — the row set, the
schemas and the status mapping have exactly one home,
[`SubZeroDev.ServiceContract`](https://github.com/The-Running-Dev/SubZeroDev.ServiceContract).
In a checkout of that repository:

```bash
npm install
npm run build   # tsc, then scripts/generate-contract.ts -- every gate in 20-contract.md runs
                # inside it, and no artifact is written if any gate fails (S2.2)
npm pack        # produces the versioned tarball this repository vendors under
                # workloads/game-service/vendor/
```

That repository's own suite is what proves these commands, not this one's CI: `npm run build`
run twice over an unchanged row set and an unchanged engine version produces a byte-identical
`dist/contract.json` (S2.10), and the published package resolves under its own semantic version
(S2.9). This repository consumes the result unmodified through `loadPublishedContract()`
(`workloads/game-service/vendor/README.md`); there is no copy of the contract here for this
repository's CI to regenerate or compare against.

## The container image

`workloads/game-service/Dockerfile`, built from this directory, stage `runtime`:

```bash
docker build --target runtime -t game-service workloads/game-service
```

It runs as `node` (UID 1000) on port 8080 (`GAME_SERVICE_PORT`), with readiness at `/readyz`. It works on a
read-only root filesystem with tmpfs mounts at `/tmp` (the TypeScript loader's cache) and at the handoff
keys directory. A stack passes the edge's handoff verification key as `GAME_SERVICE_HANDOFF_VERIFICATION_KEY_PEM_B64`,
the base64 of the public key PEM, with `GAME_SERVICE_HANDOFF_KEY_ID`; the entrypoint writes it to
`$GAME_SERVICE_HANDOFF_KEYS_DIR/<key id>.pem` before the service starts. CI builds it as
`ghcr.io/the-running-dev/platform-game-service` (`.github/workflows/container.yml`); `deploy/game-api` runs it.

## Handover notes

One fact the next effort (G2) inherits rather than discovers:

- **Single-instance is unenforced.** Nothing in G1 stops a second workload instance from being
  started. Each instance holds its own in-memory session store, so a session created against one
  is unknown to the other — it presents as `unknown_session`, not as corruption. What stands in
  for enforcement today is that G1's whole operations story is two processes started by hand; the
  real guard is G2's durable store.

MCP reaches the workload only through the edge, under the same ownership as HTTP: the workload
refuses a request without a valid assertion, MCP included (`401 assertion_refused`). Rotating the
handoff key, and keeping the workload's port reachable by the edge alone, are in
[Operating a deployment](../game-edge/README.md#operating-a-deployment).

One more finding, not a gap but worth stating before G2 needs it: the engine writes a mutated
session or save blob to its own in-memory record **before** writing through to the persistence
port supplied to it. G1's `SessionPersistence` is map-backed and total, so it never observes this
ordering — but a persistence implementation that can fail (G2's) will leave the in-memory record
ahead of the store on a write failure, and that is the question G2's persistence design has to
answer.

## Handover notes (G2)

Three facts every proof in this effort depends on:

- **No brief conflict remains.** Both this note once carried are closed by amendments to
  [`design/g2/00-brief.md`](../../design/g2/00-brief.md) (`20-contract.md`, Unresolved 2): the tenant
  conflict on 2026-08-12, which now permits the implicit tenant in every key and statement, and
  the save-lifecycle conflict on 2026-08-20, which admits saves to the lifecycle scope on their
  own clock. The `save` table's 365-day absolute lifecycle, its `expires_at` column and the sweep
  that hard-deletes past the retention horizon all stand as built.
- **The engine has ratified `concurrent_modification` under the name and brand this contract
  assumes** (`SESSION_PERSISTENCE_CONFLICT`, `SessionPersistenceConflict`), and the vendored
  engine `0.8.0` ships both — so every proof here rests on a published artifact rather than on a
  pending pull request.
- **A session's idle TTL advances only on an accepted write, never on a read.** `expires_at` is
  recomputed from the database clock on every accepted write and left untouched by every read, so
  a session read continuously for its whole TTL still expires (`20-contract.md`, Open question 8;
  invariant 59). Refreshing on read was rejected because it would put every query operation inside
  the compare-and-swap's blast radius.

## Handover notes (G4)

What the catalogue, the quota and the import depend on, as shipped in slices S1–S12
([`design/g4/90-decisions.md`](../../design/g4/90-decisions.md)):

- **The owner is one account, named in configuration.** `GAME_SERVICE_OWNER_ISSUER` and
  `GAME_SERVICE_OWNER_SUBJECT` name it; production's issuer is the operators realm, and the owner
  signs in through its `game-owner` client, the only operators client whose token carries the game
  audience. The owner routes answer anyone else exactly as an unrouted path does.
- **A start counts in the transaction that writes the session.** The month is the database clock's
  UTC month, and the defaults (`GAME_SERVICE_DEFAULT_PACKS_LIVE`,
  `GAME_SERVICE_DEFAULT_SESSIONS_PER_MONTH`) apply until the owner overrides an account's limits.
- **The import is the owner publishing.** Each campaign in the source's manifest is verified against
  its digest and published as the owner with source `import`, through the same validation an upload
  takes; a taken-down pack is skipped. A run happens at boot and every interval, only once the
  store is open and the instance lock (where enforced) is held, and a run that leaves an entry to retry keeps the previous manifest digest
  so the next interval tries again.
