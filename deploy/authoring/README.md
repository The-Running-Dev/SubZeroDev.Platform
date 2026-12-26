# authoring deployment (OpenTofu)

The authoring service at `authoring.subzerodev.com`
([`workloads/authoring`](../../workloads/authoring/README.md)), with its own Postgres and tunnel
connector. Run everything through `./deploy/tofu.ps1 authoring <command>`.

**Not ready to apply.** game-api's deploy failed on 2026-12-26 with the check workload and the
`game-api-authoring` network in its stack, so both were taken out. They go back first. The tunnel reaches the service directly, with no Platform edge
([`design/ai-authoring/90-decisions.md`](../../design/ai-authoring/90-decisions.md)).

## Before the first apply

1. `deploy/game-api` has deployed a commit whose `compose.yaml` has `game-check` and the
   `game-api-authoring` network.
2. **Room on the host.** The check container may take up to 2.5 GB
   (`GAME_API_CHECK_MEMORY_LIMIT`) and authoring 512 MB (`AUTHORING_MEMORY_LIMIT`). Measure what
   is spare (`free -h`, `docker stats`) and lower them in the var-files if need be.
3. **The signing key.** In SubZeroDev.Infra, `./tools/New-SigningKey.ps1 -App authoring`. Its private
   half is this root's `secrets.AUTHORING_SIGNING_KEY_PEM_B64`; its public half goes to game-api's
   `env` (below).
4. **The sign-in client.** Run `configure` for the members realm with the `IDP_AUTHORING_*` values
   ([`deploy/identity-provider`](../identity-provider/README.md)), then read `authoring-web`'s
   secret through the admin API.
5. **Keys only the owner has.** An Anthropic API key for the platform-paid runs; without one there
   is no generation. A random secret of at least 32 bytes that members' own keys are encrypted
   under; without one no member key is taken, and changing it means members enter keys again.

## The var-files

`$HOME\.subzerodev\authoring.tfvars.json`:

```json
{
  "initial_image": "ghcr.io/the-running-dev/platform-authoring@sha256:<64 hex>",
  "env": {
    "AUTHORING_GAME_ISSUER": "authoring.subzerodev.com",
    "AUTHORING_GAME_AUDIENCE": "game-service-authoring",
    "AUTHORING_GAME_KEY_ID": "<key id>",
    "AUTHORING_OWNER_SUBJECT": "<the owner's subject in the members realm, optional>"
  },
  "secrets": {
    "AUTHORING_SIGNING_KEY_PEM_B64": "<base64 of the private key PEM>",
    "AUTHORING_WEB_CLIENT_SECRET_B64": "<base64 of authoring-web's secret>",
    "AUTHORING_ANTHROPIC_API_KEY_B64": "<base64 of the API key>",
    "AUTHORING_MEMBER_KEY_SECRET_B64": "<base64 of the random secret>"
  }
}
```

Add to `game-api.tfvars.json`'s `env`, then apply `game-api`:

```json
{
  "GAME_API_AUTHORING_ISSUER": "authoring.subzerodev.com",
  "GAME_API_AUTHORING_AUDIENCE": "game-service-authoring",
  "GAME_API_AUTHORING_KEY_ID": "<the same key id>",
  "GAME_API_AUTHORING_VERIFICATION_KEY_PEM_B64": "<base64 of the public key PEM>"
}
```

## Apply and check

1. `./deploy/tofu.ps1 authoring plan`, then `apply`. The service applies its tables on start, and
   may restart until Postgres answers.
2. `GET https://authoring.subzerodev.com/health/deployed` answers `200` with the image's commit.
3. Signed in as a member at `/`: describe a campaign, wait for it, publish and play it.
4. From an AI client with the `authoring-assistant` client id, add
   `https://authoring.subzerodev.com/mcp` and publish a campaign.

A later push to `main` deploys the new image through `deploy-authoring` in
`.github/workflows/container.yml`.
