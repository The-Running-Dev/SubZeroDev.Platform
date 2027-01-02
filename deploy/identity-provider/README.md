# identity-provider deployment (OpenTofu)

Keycloak at `id.subzerodev.com` (decided 2026-11-27, `design/g3/90-decisions.md`), as its own stack on the
VPS, through `modules/app` of SubZeroDev.Infra. The issuers are `https://id.subzerodev.com/realms/members`,
`https://id.subzerodev.com/realms/operators` and, after Stage C is applied,
`https://id.subzerodev.com/realms/academy`. The passkey relying-party ID is exactly `id.subzerodev.com`.
This root manages:

- the Portainer Git stack `identity-provider` (`compose.yaml` and `compose.tunnel.yaml`): Keycloak 26.8.1
  on its own PostgreSQL 17, a filtering proxy, the tunnel connector, and the scheduled backup's two
  services (see "Backups"), and the two invitation services (see "The invitation service" and "The
  academy realm"). The one published port is Keycloak's, on the host's loopback address (see "The admin
  console");
- a Cloudflare tunnel and the DNS record for `id.subzerodev.com`, which reaches only the proxy;
- during an admin session only, a second hostname that reaches Keycloak itself (see "Admin sessions");
- the database password (`POSTGRES_PASSWORD`, in `modules/app`) and Keycloak's bootstrap admin password
  (`admin_password`), generated once and kept in the encrypted state.

Every image is pinned by digest in `compose.yaml`, so nothing deploys this stack: there is no image
variable, no deploy job and no GitHub setting. A new version is a change to `compose.yaml`, which an
`apply` sends to Portainer. Two are built by this repository's `container.yml`: the invitation service's,
`platform-identity-invites`, and Keycloak with the members email theme, `platform-identity-keycloak`
(`workloads/identity-provider/keycloak.Dockerfile`). A new one of either is the digest its Publish job prints.

The realms are not configured here. `npm run cli -- configure` in `workloads/identity-provider` writes
them, from the files in `realm/`, during an admin session. Name the realm every time: `configure`
refuses a production Keycloak without `--realm NAME` or `--all-realms`, and refuses a missing
production value before changing anything. The `academy` realm has its own section, "The academy realm".

Run everything through `./deploy/tofu.ps1 identity-provider <command>`: it loads credentials from your
User-scope environment and the stack's values from a private var-file outside the repository.

## What id.subzerodev.com serves

The proxy passes on `/realms/members/`, `/realms/operators/`, `/realms/academy/` and `/resources/`, the
paths Keycloak's reverse-proxy guide says to expose, and answers `404` to everything else. So the `master` realm, the
admin console, the admin REST API, `/health` and `/metrics` are not public. It also refuses, before
matching, any path that names a parent directory, carries a path parameter (`;`), or encodes a dot, a
slash or a backslash, so no spelling of an admin path reaches Keycloak through an allowed prefix. The
query string is not filtered; Keycloak handles it.

Keycloak trusts `X-Forwarded-*` from the proxy's fixed address only (`10.213.81.10` on `front`). The
proxy sets the visitor's address from `CF-Connecting-IP`, so brute-force detection and the stored
events see the visitor, not the tunnel. The proxy keeps no access log.

## The admin console

```powershell
./deploy/identity-provider/Open-KeycloakConsole.ps1 -SshTarget <user@host>
```

It needs SSH to the host from the machine it runs on, and nothing public is opened. It tunnels
`localhost:18080` to Keycloak, copies the bootstrap admin's password to the clipboard and opens the
console. Two settings make this work: `--hostname-admin` in `compose.yaml`, and the `master` realm's
frontend URL, which the script sets on its first run.

To add a sign-in client: choose the realm (`operators` for the owner's own tools), then **Clients**,
**Create client**. For a server-side app, turn **Client authentication** on, keep **Standard flow**,
give the exact redirect URI, and require PKCE `S256`. The secret is on the client's **Credentials** tab.

A client made this way is not in `realm/<name>.json`, so `check` does not judge it and a rebuild from the
files would not make it; the database backup holds it. A later `configure` leaves it alone, but puts back
any change made in the console to a client or realm setting that the file does name. Registering a client
in one step, with the record in the repository, is
[#558](https://github.com/The-Running-Dev/SubZeroDev.Platform/issues/558).

## Admin sessions

Until the Cloudflare Access gate exists (SubZeroDev.Infra PR #6), the admin side is reached through a
tunnel route that exists only for the session:

1. Choose a label nobody can guess, such as `id-admin-` and 12 random lowercase letters and digits, and
   open the session:

   ```powershell
   ./deploy/tofu.ps1 identity-provider apply -var admin_route=<label>
   ```

   This adds a tunnel route and a DNS record. It does not restart the stack.
2. In `workloads/identity-provider`, set `KC_BASE_URL` to `https://<label>.subzerodev.com` and
   `KC_BOOTSTRAP_ADMIN_PASSWORD` from `./deploy/tofu.ps1 identity-provider output -raw admin_password`,
   with the production values below, and run `npm run cli -- configure --realm NAME`,
   `check --realm NAME`, `invite` or `reset`.
   Set them for that terminal only; never write them to a file in the repository.
3. Close the session by applying without the variable:

   ```powershell
   ./deploy/tofu.ps1 identity-provider apply
   ```

   The plan removes only the route and its DNS record. Check that `https://<label>.subzerodev.com` no
   longer answers.

While a session is open, that hostname reaches the `master` realm and the admin API from the internet,
behind the bootstrap admin's 48-character password. Keep sessions short.

The CLI uses the admin REST API, which works through the admin hostname. The admin console does not: it
is reached through an SSH tunnel instead ("The admin console").

The production values, which differ from the test defaults in `workloads/identity-provider` ("Run it"):

| Variable | Value |
|---|---|
| `IDP_WEBAUTHN_RP_ID` | `id.subzerodev.com` |
| `IDP_DASHBOARD_REDIRECT` | `https://dashboard.subzerodev.com/auth/callback` |
| `IDP_DASHBOARD_MCP_AUDIENCE` | `https://dashboard.subzerodev.com/mcp`, the MCP endpoint's URL, which the Dashboard requires in an assistant's token |
| `IDP_SMTP_HOST`, `IDP_SMTP_PORT`, `IDP_SMTP_SSL`, `IDP_SMTP_STARTTLS` | `smtp.resend.com`, `465`, `true`, `false` |
| `IDP_SMTP_AUTH`, `IDP_SMTP_USER` | `true`, `resend` |
| `IDP_SMTP_PASSWORD` | a Resend API key with sending access, restricted to `id-mail.subzerodev.com` |
| `IDP_SMTP_FROM` | `no-reply@id-mail.subzerodev.com` |
| `IDP_EMAIL_BRAND` | `SubZeroDev Adventures`, the name the members' enrolment email welcomes them to and puts in its subject |
| `IDP_EMAIL_HOME_URL` | `https://adventures.subzerodev.com/`, the home link the enrolment email gives for signing in after setup |
| `IDP_GAME_AUDIENCE` | `https://game-api.subzerodev.com/`, which `GAME_API_TOKEN_AUDIENCE` in `deploy/game-api`'s var-file must equal; both realms use it (members' `game-cli`, operators' `game-owner`) |
| `IDP_ADVENTURES_REDIRECT` | `https://adventures-api.subzerodev.com/api/auth/members/callback` |
| `IDP_ADVENTURES_AUDIENCE` | `https://adventures-api.subzerodev.com/` |
| `IDP_AUTHORING_AUDIENCE` | `https://authoring.subzerodev.com/`, which the authoring service requires in an AI client's token; members' `authoring-assistant` only |
| `IDP_AUTHORING_WEB_AUDIENCE` | `https://authoring.subzerodev.com/web`, which the authoring page's routes require; `authoring-web` only |
| `IDP_AUTHORING_WEB_REDIRECT` | `https://authoring.subzerodev.com/signin-callback` |
| `IDP_AUTHORING_WEB_HOME` | `https://authoring.subzerodev.com/`, where signing out returns |

`IDP_GAME_CLI_REDIRECT` keeps its loopback default in both realms. The event expiries keep their test values while
event retention is undecided.

The `academy` realm takes `IDP_WEBAUTHN_RP_ID` and the `IDP_SMTP_*` values above, except the sender, and
these. `--all-realms` sets one sender for every realm, so configure `academy` on its own.

| Variable | Value |
|---|---|
| `IDP_SMTP_FROM` | `academy@id-mail.subzerodev.com` |
| `IDP_ACADEMY_REDIRECT` | `https://academy.subzerodev.com/api/sign-in/callback` |
| `IDP_ACADEMY_EMAIL_BRAND` | `SubZeroDev Trading Academy` |
| `IDP_ACADEMY_EMAIL_HOME_URL` | `https://academy.subzerodev.com/` |

Every `configure` writes the mail settings, so set the SMTP values on every run; `configure` refuses to
run without the password when the realm asks for SMTP authentication.

## The var-file

`$HOME\.subzerodev\identity-provider.tfvars.json` (or the path in `PLATFORM_IDENTITY_PROVIDER_TFVARS`)
must exist. It holds the scheduled backup's destination and recipient, none of it secret (see
"Backups"):

```json
{
  "backup": {
    "bucket": "<bucket name>",
    "endpoint": "https://<account id>.r2.cloudflarestorage.com",
    "public_key": "<the exported public key, base64 on one line>"
  }
}
```

`admin_route` is passed with `-var` for a session, never stored here.

Credentials, from User-scope environment variables: `CLOUDFLARE_API_TOKEN`, `R2_ACCOUNT_ID`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `TF_VAR_state_passphrase`, `TF_VAR_portainer_api_key`,
`TF_VAR_cf_access_client_id`, `TF_VAR_cf_access_client_secret`, and the backup bucket's token,
`TF_VAR_backup_access_key_id` and `TF_VAR_backup_secret_access_key`. No dispatch token: this root writes
no GitHub settings. `GITHUB_TOKEN` falls back to `gh auth token`.

## First apply

The first apply is an operator step.

1. Check that nothing on the host already uses `10.213.81.0/28` (`docker network ls`, then
   `docker network inspect`). Docker refuses to create an overlapping network, so a clash fails the
   stack; it does not shadow anything. Choosing another subnet means changing the subnet, the range,
   the proxy's address and `--proxy-trusted-addresses` in `compose.yaml` together.
2. SubZeroDev.Infra's `modules/app` must be at `v2.8.0` (the `ref` in `main.tf`).
3. `./deploy/tofu.ps1 identity-provider plan`. Expect the stack, the tunnel and its configuration, the
   `id` DNS record and the two passwords to be created, and nothing in GitHub.
4. `./deploy/tofu.ps1 identity-provider apply`. Then
   `https://id.subzerodev.com/realms/master/.well-known/openid-configuration` answers `404`, and a second
   `plan` shows no changes.
5. Open an admin session and run `configure --realm members` and `configure --realm operators`, then
   `check --realm` for each. After that,
   `https://id.subzerodev.com/realms/members/.well-known/openid-configuration` answers `200` with the
   issuer `https://id.subzerodev.com/realms/members`, and the same holds for `operators`. Close the
   session.

The first apply was done on 2026-11-28. Two things it showed:

- **Portainer answered `EOF` on the stack create.** Compose waits for the health checks, which takes
  longer than the roughly 100 seconds Cloudflare allows the proxied API, and Portainer before 2.45
  deploys inside the request. Portainer still finished, about 70 seconds later, so the stack existed
  but was not in state. The first apply imported it:
  `tofu import module.app.portainer_stack.this 3-<stack id>-standalone-repository`, then checked that
  `plan` showed an update in place, not a replacement. The import leaves `additional_files` empty,
  which forces a replacement; it was set in state to `["deploy/identity-provider/compose.tunnel.yaml"]`.

  The host was upgraded to Portainer 2.45.4 on 2026-11-29. From 2.45 Portainer deploys after it
  answers, so the timeout should not recur, and `modules/app`'s `portainer_deploys_asynchronously`
  check passes. The first redeploy through 2.45, on 2026-11-29, took 1m44s and finished without an
  `EOF`. If an `EOF` comes back, the module README's "Portainer older than 2.45" section gives the
  recovery: after an update, wait and run `plan`; after a create, wait and `apply` again, which adopts
  the stack by name.
- **Replacing `random_password.bootstrap_admin` changes only the stack's environment.** Keycloak reads
  the bootstrap variables on its first boot only, so the stored password stays the old one. To rotate
  it, apply the replacement, then set the new value from `tofu output -raw admin_password` through the
  admin API (`PUT /admin/realms/master/users/<id>/reset-password`) in an admin session.

Plan output can show the stack's environment values, which are secrets, because the refresh reads them
back from Portainer. Keep it out of logs and notes.

State is in R2 at `apps/subzerodev-platform-identity-provider.tfstate`, encrypted with
`TF_VAR_state_passphrase`.

The database is the named volume `identity-provider_postgres`. Removing the stack in Portainer does not
remove it.

## Rotating the database password

Like the bootstrap admin password, `POSTGRES_PASSWORD` is read once: Postgres reads it only when it
initializes the volume, so replacing it changes the stack's environment and Keycloak's
`KC_DB_PASSWORD`, not the `keycloak` role. Rotate it in three steps, so Keycloak never starts with a
password the database refuses:

1. Replace the password in state only. This touches no stack:

   ```powershell
   ./deploy/tofu.ps1 identity-provider apply '-replace=module.app.random_password.generated["POSTGRES_PASSWORD"]' '-target=module.app.random_password.generated["POSTGRES_PASSWORD"]'
   ```

2. Set the new value on the role in the running database. Read it from
   `./deploy/tofu.ps1 identity-provider show -json` (`module.app`, the `result` of
   `random_password.generated["POSTGRES_PASSWORD"]`) into a variable, never to the screen, and send
   `ALTER USER keycloak WITH PASSWORD '<value>';` on standard input to
   `docker exec -i identity-provider-db-1 psql -U keycloak -d keycloak -v ON_ERROR_STOP=1` on the host,
   so the value is not in a command line. Keycloak's open connections keep working.
3. `./deploy/tofu.ps1 identity-provider apply`. Portainer redeploys the stack and Keycloak starts with
   the new value. Check that Keycloak is healthy, its log has no `password authentication failed`, the
   `members` and `operators` discovery documents answer `200`, and a second `plan` is clean.

The password was rotated this way on 2026-11-29, after the first apply's value had shown in an
operator's terminal.

## Backups

The stack copies the realm's database off the VPS at start and daily at 02:30 UTC (decided 2026-11-30):

- `backup` runs `pg_dump` and pipes it through a digest into `gpg`, encrypted to the owner's public key,
  so the plaintext dump never touches a disk and the VPS cannot read a copy back. Beside each
  `identity-provider-<UTC time>.dump.gpg` it writes `.dump.meta.json`, the sidecar `restore` checks.
  It holds the database password and is only on the `db` network, which has no way out.
- `upload` holds the bucket's token, is on its own network and never reaches the database. Every five
  minutes it moves finished copies to the bucket and never overwrites one.
- Copies wait between the two on a memory-only volume (256 MB; a dump is about 1 MB today).
- The bucket's lock keeps every copy as written for 30 days, and its lifecycle rule deletes it after 31.

`backup` is unhealthy when no copy has succeeded for 26 hours, and a failed run says so in its log and
retries an hour later; `upload` is unhealthy when a copy has waited more than an hour. Nothing alerts on
either yet: look at the stack in Portainer. Every redeploy also takes a copy.

### Setting it up

An owner step, once, before the first apply that carries these services. Nothing here goes in the
repository.

1. In the Cloudflare dashboard, create an R2 bucket for the copies, such as
   `subzerodev-identity-backups`, separate from the state bucket.
2. In the bucket's settings, add a bucket lock rule on all objects, retained 30 days, and an object
   lifecycle rule deleting objects 31 days after upload. The lock must be shorter than the lifecycle
   rule, or the rule cannot delete.
3. Create an R2 API token with **Object Read & Write**, applied to that bucket only. R2 has no
   write-only permission; the lock is what stops the token deleting or overwriting a copy. Save its
   access key ID and secret access key as `TF_VAR_backup_access_key_id` and
   `TF_VAR_backup_secret_access_key` at User scope.
4. Make the key pair on your own machine (Git for Windows includes `gpg`):

   ```powershell
   gpg --quick-generate-key "SubZeroDev identity backup" default default never
   ```

   Give it a passphrase. Note the fingerprint it prints, then export the public half and encode it:

   ```powershell
   gpg --export --output identity-backup.pub.gpg <fingerprint>
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("identity-backup.pub.gpg"))
   ```

   The private key never goes to the VPS. Keep a copy somewhere other than this machine
   (`gpg --export-secret-keys --armor <fingerprint>`, still protected by its passphrase): without it no
   copy can be read.
5. Put the bucket name, `https://<account id>.r2.cloudflarestorage.com` and the base64 key in the
   var-file's `backup` object ("The var-file").
6. `./deploy/tofu.ps1 identity-provider plan`. Expect an update in place to the stack and nothing
   else; then `apply`.
7. Within a few minutes the bucket holds the first `.dump.gpg` and its `.dump.meta.json`. `backup`'s log
   names the key's fingerprint, which must be yours. Decrypt that copy once ("Reading a copy") to know
   the key works.

This was done on 2026-12-01. The bucket is `subzerodev-identity-backups`, with a bucket lock of 30 days
and a lifecycle rule deleting after 31, both on all objects; the token is an account token scoped to
that bucket. The plan was one update in place to the stack, and the redeploy took 4m28s. `backup`
encrypted its first copy, `identity-provider-20261201T175133Z`, to the owner's key
`A3ADE5AAD307C52E95BD7DF7BA986C43DC3423B9`; `upload` moved it and its sidecar to the bucket at the
next pass. The owner downloaded and decrypted that copy, and its sha256 and size matched the sidecar.
That met R1's first part: the backup that leaves the VPS, beside the owner-only restore already
rehearsed on a disposable stack.

Every later apply, an admin session's included, needs the var-file's `backup` object and both
`TF_VAR_backup_*` variables.

### Reading a copy

Download a `.dump.gpg` and its `.dump.meta.json` from the bucket into the same folder, outside the
repository, and decrypt it beside its sidecar:

```powershell
gpg --output identity-provider-<time>.dump --decrypt identity-provider-<time>.dump.gpg
```

The `.dump` and `.dump.meta.json` are then what `backup --out` writes; the restore procedure in
[`workloads/identity-provider`](../../workloads/identity-provider/README.md#restoring-the-realm-owner-only)
takes them. The plaintext dump holds the realm's signing keys and every member's credentials: delete it
when done.

## The invitation service

The `invites` service lets a consumer's admin page invite a member in one step
([`workloads/identity-provider`](../../workloads/identity-provider/README.md), "The invitation service").
It reaches Keycloak's admin API over `admin`, an internal network shared only with Keycloak, and is
reached only over `identity-invites`, an internal network that a consumer's API joins by name. Its
journal is the `invites` volume.

It needs two values in the stack. One command does the whole first rollout, from this repository with
Automation's checkout beside it:

```powershell
& ../SubZeroDev.Automation/Invoke-AdminSession.ps1 -ConfigPath deploy/identity-provider/invite-client-session.json
```

[`invite-client-session.json`](invite-client-session.json) says what it does, and `-WhatIf` lists it without
opening anything ([Admin sessions](https://github.com/The-Running-Dev/SubZeroDev.Automation/blob/main/docs/admin-session.md)).
In order, it:

0. Runs `tofu init`, so a module ref that moved since the last init (a new Infra tag) cannot fail the applies.
1. Opens an admin session (`apply -var admin_route=<label>`). The apply also creates the two networks and
   the `invites` service, which starts with a placeholder `invite_client_secret` that nothing calls yet, and
   generates `invite_api_secret`; Keycloak restarts once to join `admin`.
2. Runs `npm run cli -- configure --realm members` with the production values, which creates the
   `invite-service` client and grants its service account its roles; `configure` ends with `check`.
3. Reads the client's secret through the admin REST API (the admin console does not work through the admin
   hostname) and writes it into the var-file as `invite_client_secret`.
4. Closes the session with `apply`, which gives the `invites` service the real secret, and checks that the
   session's hostname no longer answers. A step that fails still closes the session.

It reads the Resend key from `IDP_SMTP_PASSWORD`, else from `~/.subzerodev/identity-provider-smtp.key`, else
asks for it once, and the var-file from `PLATFORM_IDENTITY_PROVIDER_TFVARS`, else from the default path.
Both applies run with `-auto-approve`, since the plan is the stack and the route only; read it in the output.
Run it again whenever the client's secret should be re-read. The variable `invite_client_secret` has no
default, so a plain `apply` without the secret in the var-file fails first: that is deliberate, since the
stack refuses to start the service without it.

Then `./deploy/tofu.ps1 identity-provider output -raw invite_api_secret` is the consumer's
`PLATFORM_INVITES_SECRET`. Its `PLATFORM_INVITES_URL` is `http://identity-invites:8080`, once its API has
joined `identity-invites`.

### The workflows client

The operators client `workflows` (decided 2026-12-26) is created, and its secret read, by one more admin session:

```powershell
if (-not (Test-Path ~/.subzerodev/workflows.json)) { Set-Content ~/.subzerodev/workflows.json '{}' }
& ../SubZeroDev.Automation/Invoke-AdminSession.ps1 -ConfigPath deploy/identity-provider/workflows-client-session.json
```

[`workflows-client-session.json`](workflows-client-session.json) opens the session, runs
`npm run cli -- configure --realm operators` with the production values, and saves the secret as
`sign_in_client_secret` in `~/.subzerodev/workflows.json`, where
SubZeroDev.Workflows' `deploy/tofu.ps1` reads it. It then closes the session and checks that the hostname no
longer answers. `configure` makes the whole operators realm match the definition, not this client alone. It
reads the Resend key from `IDP_SMTP_PASSWORD`, else from `~/.subzerodev/resend-id-mail-smtp.key`. Both applies
run with `-auto-approve`, so first read `./deploy/tofu.ps1 identity-provider plan`: it must show no change.

### The chat client

The operators client `chat` (decided 2026-12-27) is created, and its secret read, the same way:

```powershell
if (-not (Test-Path ~/.subzerodev/chat.json)) { Set-Content ~/.subzerodev/chat.json '{}' }
& ../SubZeroDev.Automation/Invoke-AdminSession.ps1 -ConfigPath deploy/identity-provider/chat-client-session.json
```

[`chat-client-session.json`](chat-client-session.json) saves the secret as `sign_in_client_secret` in
`~/.subzerodev/chat.json`, for the login proxy that SubZeroDev.Infra runs in front of the chat server. All
that "The workflows client" says about the realm, the Resend key and the plan before the run holds here.

### The academy realm

The `academy` realm ([`design/academy-realm-plan.md`](../../design/academy-realm-plan.md)) is served at
`https://id.subzerodev.com/realms/academy` and has its own invitation service, `invites-academy`. The
Trading Academy's API joins `identity-invites-academy` by name and calls
`http://identity-invites-academy:8080`. Its caller secret is
`./deploy/tofu.ps1 identity-provider output -raw academy_invite_api_secret`.

#### Before merging Stage C: complete Stage B

Run this session on the currently deployed, pre-Stage-C revision, **before merging the deployment
change**. It uses two automatic applies; first read `./deploy/tofu.ps1 identity-provider plan -input=false`
and require no pending changes. If Stage B already succeeded, verify its saved results instead of
rerunning it.

The realm is configured, and both its client secrets read, by one admin session:

```powershell
if (-not (Test-Path ~/.subzerodev/tradingacademy.json)) { Set-Content ~/.subzerodev/tradingacademy.json '{}' }
& ../SubZeroDev.Automation/Invoke-AdminSession.ps1 -ConfigPath deploy/identity-provider/academy-session.json
```

[`academy-session.json`](academy-session.json) runs `configure --realm academy` with the production values.
It puts the `invite-service` secret in the var-file as `academy_invite_client_secret`, and the `academy`
secret in `~/.subzerodev/tradingacademy.json` as `sign_in_client_secret`. The Academy's deployment reads
the second. Verify both values exist without printing them, that the academy invitation client secret
is not the members invitation client secret, that `configure --realm academy` ended with `check`, and
that the temporary admin hostname no longer answers. `academy_invite_client_secret` has no default and
must not be null, blank or the members secret. Do not merge Stage C until these checks pass.

If Stage C was merged prematurely and the secret is missing, do not insert a placeholder or attempt
another admin-session apply from the Stage C root. Revert Stage C on the deployed repository branch
first (Portainer reads that branch), confirm the old stack is unchanged, and finish Stage B before
reintroducing Stage C.

#### First apply of the realm's route and invitation service

The plan's "F6" is the full list. Before merging Stage C, record the clean baseline plan and the
completed Stage B checks above, plus:

- `check` passing for `members` and `operators`, their client lists and settings without secrets, and a
  digest of each client secret.
- The running image digests, and the volumes `identity-provider_postgres` and `identity-provider_invites`.
- A verified backup: a fresh copy, decrypted ("Reading a copy"), its sha256 matched, and restored into a
  disposable database.

Run `./deploy/tofu.ps1 identity-provider plan -input=false` against the Stage C root with the genuine
saved credentials, before merging. It must show the stack updated in place, one new password, and no
replacement of the stack, state or a volume. Do not record plan contents containing secrets. Once
merged, apply from that revision after authorization and recheck the plan if the state changed. The
apply restarts Keycloak and the proxy, so sign-in is unavailable for every realm meanwhile (about 2 to
5 minutes on past redeploys).

Then verify:

1. `check --realm` for all three realms in an admin session.
2. `https://id.subzerodev.com/realms/academy/.well-known/openid-configuration` answers with that issuer.
3. `invites-academy` is ready. On the host:

   ```sh
   docker exec identity-provider-invites-academy-1 node -e "fetch('http://127.0.0.1:8080/readyz').then((r) => { console.log(r.status); if (!r.ok) process.exitCode = 1 }, () => { process.exitCode = 1 })"
   ```

4. Invite only the owner, then enrol a passkey from the email and verify that the realm accepts it:

   ```sh
   docker exec identity-provider-invites-academy-1 node -e "fetch('http://127.0.0.1:8080/invites', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.INVITE_API_SECRET, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'academy-owner', email: process.argv[1] }) }).then(async (r) => { console.log(r.status, await r.text()); if (!r.ok) process.exitCode = 1 }, () => { process.exitCode = 1 })" you@example.com
   ```

5. Record the owner's academy subject for the Academy's `ACCESS_REQUEST_OWNER` without recording tokens
   or credentials. Verify the academy client's application sign-in when the Academy API is deployed
   with intake disabled; realm enrolment alone is not proof of that client flow.
6. The existing secret digests match, Adventures sign-in and one invitation resend work, an `operators`
   client authenticates, and `invites` stays healthy with `invites-academy` stopped. Restart
   `invites-academy` and verify `/readyz` again.

Until the recorder covers `academy` (the plan's Stage D), only the owner is invited, and a restore
follows [the manual steps](../../workloads/identity-provider/README.md#the-academy-realm-after-a-restore).

**Rollback:** if the Academy API has been deployed, close its intake and stop or disconnect that API
from `identity-invites-academy` first. Otherwise a consumer attached to the external network can block
its removal, and the API's caller secret will no longer be valid. Revert Stage C on the deployed
repository branch and inspect the plan before applying. Verify the academy route and service are gone;
inspect the unused networks rather than assuming the stack update removed them. Disable the realm in
an admin session; do not delete it. Verify the existing realms and services again. Keep the database,
the `invites-academy` volume and the var-file entry. Do not run `down -v`, and do not run `configure`
for `academy` while it is meant to stay disabled.

The reverted OpenTofu root removes the academy caller-password resource and its output. Re-enabling
Stage C later may generate a different caller secret; refresh the Academy's deployment configuration
from the new output before restarting its API. Never rotate or replace the members credentials as
part of this rollback.

The local, no-deploy regression checks run from the repository root:

```powershell
node --test deploy/identity-provider/tests/stage-c.test.mjs
```

They require OpenTofu and Docker Compose but no Docker engine, real credentials, provider downloads or
remote state. A green result does not exercise a live apply or rollback.

## Open, and not settled here

- **Backups and R1.** An operator pulls a backup of this stack to their own machine (2026-11-30):

  ```powershell
  npm run cli -- backup --out D:\backups\members-YYYYMMDD.dump --docker-host ssh://USER@HOST
  ```

  run from `workloads/identity-provider`. It needs SSH access to an account on the host that can run
  `docker`; `--docker-host` (or `IDP_DOCKER_HOST`) aims the container lookup, the dump and the clock
  reading at that engine, and the default compose project `identity-provider` is this stack's. The
  dump holds the realm's signing keys and every member's credentials: keep it outside the repository
  (it is refused there) and off shared storage. Nothing is written on the host and the stack is not
  changed. This is a manual pull. R1 is split (decided 2026-11-30): before `game-api` goes live, a
  scheduled copy that leaves the VPS ("Backups", live and its first copy decrypted by the owner on
  2026-12-01), and the owner-only restore in
  [`workloads/identity-provider`](../../workloads/identity-provider/README.md#restoring-the-realm-owner-only),
  rehearsed on a disposable stack. The identity-restore recorder waits until before anyone other
  than the owner enrols. Nothing alerts on an unhealthy backup until the Watchdog does.
- **The Access gate** (SubZeroDev.Infra PR #6) would replace the session route with a gated admin host.
- **The Resend domain** is ready. `id-mail.subzerodev.com` is verified in Resend (Ireland, sending
  only); its DNS records (DKIM, and the return path that carries SPF) are applied from SubZeroDev.Infra's
  `mail-dns` root (The-Running-Dev/SubZeroDev.Infra#14). The API key ("Platform identity SMTP", sending
  access, restricted to `id-mail.subzerodev.com`) is in `$HOME\.subzerodev\resend-id-mail-smtp.key` on
  the operator's machine; pass it as `IDP_SMTP_PASSWORD`.
- **Event retention** and **D3** (the brute-force numbers) are as in `workloads/identity-provider`.
