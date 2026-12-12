# adventures-edge deployment (OpenTofu)

Platform's edge in `PassThrough` mode in front of Adventures, as its own stack on the VPS, through
`modules/app` of SubZeroDev.Infra. This root manages:

- the Portainer Git stack `adventures-edge` (`compose.yaml` and `compose.tunnel.yaml`), reaching Adventures at
  `http://adventures-api:8787` over `adventures-edge-upstream`, an internal network the stack creates and the
  Adventures API joins. The stack also creates `adventures-edge-ingress`, the network Adventures' tunnel
  connector reaches the edge on (see "Trusted proxy"), and `tunnel`, its own connector's network to the edge.
  It does not join the shared `proxy-net` (SubZeroDev.Infra issue 30);
- a Cloudflare tunnel and DNS record for the edge's **own** health hostname, `adventures-edge.subzerodev.com`,
  which the deploy checks. Players never use it;
- the repository variable `DEPLOY_ADVENTURES_EDGE_ENABLED`, which turns on the `deploy-adventures-edge` job;
- the repository's GitHub `production` environment and its `INFRA_DISPATCH_APP_CLIENT_ID` and `INFRA_DISPATCH_APP_KEY`, which both deploy jobs use.
  This root owns them, so apply it before `deploy/game-api`.

It does **not** move players. They keep reaching Adventures at `adventures-api.subzerodev.com`, whose tunnel
route belongs to the Adventures stack. Pointing that route at `http://adventures-edge-ingress:8080` is the cutover,
made in the Adventures repository; pointing it back is the rollback (`workloads/game-edge/README.md`,
"Rolling back Adventures").

Run everything through `./deploy/tofu.ps1 adventures-edge <command>`: it loads credentials from your
User-scope environment and the stack's values from a private var-file outside the repository.

## Live since 2026-11-26

Adventures' tunnel route for `adventures-api.subzerodev.com` has pointed at `http://adventures-edge-ingress:8080`
since 2026-11-26 (SubZeroDev.Adventures #107, #111). Cloudflare terminates TLS.

[`workloads/adventures-proof/scripts/live-smoke.ts`](../../workloads/adventures-proof/scripts/live-smoke.ts)
last passed on 2026-12-04, 16 checks of 16, against the edge on `180d2c0`. That revision includes #458,
which keeps the caller's connection open after a bodyless answer such as a preflight's `204`. The edge
also admits 300 requests a minute per caller (`design/g4/90-decisions.md`, 2026-12-04). The smoke signs in
through the `members` realm by default, so run it without `--provider`:

```
npx tsx scripts/live-smoke.ts --api https://adventures-api.subzerodev.com --site https://adventures.subzerodev.com
```

Run it from `workloads/adventures-proof`. It spaces its calls 1.1 s apart, inside even the edge's
default budget of 60 a minute, so it does not exercise the higher limit. It prints a report with no
cookie or token in it.

- **Revisions.** The edge reported `180d2c0` and Adventures `f5b3077`, read through the edge.
- **Routes.** Adventures itself answered each of its 60 routes. None came back as route-not-found,
  and none was answered by the edge, so there was no `502`, `503 workload_unreachable` or `429`.
- **Path not found.** A path Adventures has no route for came back as Fastify's own route-not-found.
- **Guest.** One guest was minted, started a session from the campaigns list and read it back. Its
  next call recognised it without minting a second one, and the run logged it out at the end.
  Adventures refused the guest with `403` on each of the 13 routes a guest may not use.
- **Cross-origin write.** A preflight from Adventures' site was answered `204` and allowed with
  credentials. The write from the site that followed it was answered `200` to that origin, and a write
  from a foreign origin was refused with `origin_check/forbidden_origin`.
- **Sign-in start.** It redirects to `id.subzerodev.com`'s `members` realm, back to this host, and keeps
  its state in an `HttpOnly`, `SameSite=Lax`, `Secure` cookie. A callback with no code or state goes
  back to the site with `invalid_oauth_state`.
- **Recorded, not failed.** `POST /api/content/refresh` answers `503` from Adventures itself, because
  content refresh is not configured on this deployment.

Not checked by the script, and moved to the Adventures identity migration (`design/g3/90-decisions.md`,
2026-12-02). Both were settled there on 2026-12-02:

- **A completed member sign-in.** Adventures signs in through the `members` realm at `id.subzerodev.com`
  (SubZeroDev.Adventures #122). The owner signed in through the edge on revision `cc60633`, and the
  sign-in reached the owner's existing player and its achievements.
- **A sign-in from before cutover still being recognised.** Not kept. The member sessions minted through
  Supabase were ended at cutover, so a member signs in again through `id.subzerodev.com`. The owner's
  player moved to the new identity, so it keeps its progress.

## Trusted proxy

The edge counts each anonymous caller against `GameEdge:AbuseLimits` by address. Behind the tunnel the
connection always comes from Adventures' `cloudflared`, so the edge trusts that one address
(`GameEdge:TrustedProxies`) and counts the visitor's address that Cloudflare appends to `X-Forwarded-For`.
Each player then has a budget of their own instead of all of them sharing one.

`TrustedProxies` takes exact addresses, and a container's address on a shared network is not fixed, so the
connector reaches the edge on a network of their own:

- `adventures-edge-ingress`, created by this stack: subnet `10.213.80.0/28`, with dynamic addresses limited
  to `10.213.80.0/29`.
- Adventures' `compose.tunnel.yaml` attaches its `cloudflared` at `10.213.80.10`, the address the edge trusts.
  Nothing else joins the network, and Docker never assigns that address dynamically.
- Its route is `http://adventures-edge-ingress:8080`, an alias that resolves on this network only, so the
  connector always arrives from the trusted address. `adventures-edge` also resolves on `tunnel`, which
  only this stack's own connector joins.

Before the first apply, check that nothing on the host already uses `10.213.80.0/28` (`docker network ls`,
then `docker network inspect`). Docker refuses to create an overlapping network, so a clash fails the
deploy; it does not shadow anything. Choosing another subnet means changing the address here, in
`compose.yaml`, and in Adventures' `compose.tunnel.yaml`.

While Adventures' connector is attached, Compose cannot remove the network, and the same holds for
`adventures-edge-upstream` once the Adventures API joins it. To take this stack down, first detach Adventures
(its `deploy/README.md`, "Platform's edge").

## The var-file

`$HOME\.subzerodev\adventures-edge.tfvars.json` (or the path in `PLATFORM_ADVENTURES_EDGE_TFVARS`):

```json
{
  "initial_image": "ghcr.io/the-running-dev/platform-game-edge@sha256:<64 hex>"
}
```

`health_route` defaults to `adventures-edge` (the 2026-11-26 ruling); set it here only to override that.

`initial_image` is used only when the stack is created; deploys own the image afterwards. Take it from a
`main` run of `.github/workflows/container.yml` (the `edge` job's digest). Until the switch exists, that run
builds and pushes the images and skips both deploy jobs.

Credentials, from User-scope environment variables: `CLOUDFLARE_API_TOKEN`, `R2_ACCOUNT_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TF_VAR_state_passphrase`, `TF_VAR_portainer_api_key`,
`TF_VAR_cf_access_client_id`, `TF_VAR_cf_access_client_secret`, `TF_VAR_dispatch_app_client_id` (the Client ID, `Iv...`, of the GitHub
App with only Actions: read and write, installed on SubZeroDev.Infra only) and `DISPATCH_APP_KEY_PATH` (the path
of that App's `.pem`, which `tofu.ps1` reads). `GITHUB_TOKEN` falls back to `gh auth token`.

## First apply

1. SubZeroDev.Infra's `modules/app` must be at `v2.8.0` (the `ref` in `main.tf`); `tofu init` fails until
   that tag exists.
2. `./deploy/tofu.ps1 adventures-edge plan`. Expect the stack, the tunnel and its DNS record, the
   `production` environment, `INFRA_DISPATCH_APP_CLIENT_ID` and `INFRA_DISPATCH_APP_KEY` and `DEPLOY_ADVENTURES_EDGE_ENABLED` to be created.
3. `./deploy/tofu.ps1 adventures-edge apply`. Then `GET https://adventures-edge.subzerodev.com/health/deployed` answers
   `200` with the commit of `initial_image`, `docker network inspect adventures-edge-ingress` shows the
   subnet above, and a second `plan` shows no changes.

State is in R2 at `apps/subzerodev-platform-adventures-edge.tfstate`, encrypted with `TF_VAR_state_passphrase`.

## Deploys

A push to `main` builds and pushes the edge image, then `deploy-adventures-edge` starts the Infra deploy
workflow with its digest. Infra checks the image's revision label, redeploys the stack and waits until
`/health/deployed` reports that commit, which it does only once the edge reaches Adventures' `/readyz`.
