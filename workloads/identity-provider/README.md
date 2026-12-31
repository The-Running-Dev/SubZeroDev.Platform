# identity-provider

The identity provider for members, operators and the academy: Keycloak 26.8.1, run as a **workload** beside the edge and
game-service. It is not a Platform package (ADR-009). Platform validates the tokens it issues
through the generic bearer path; nothing in Platform knows it is Keycloak.

What this workload owns:

- `docker-compose.yml`: Keycloak (pinned by digest) on its own PostgreSQL 17, with a mail catcher
  (mailpit) that receives every message Keycloak sends. It is for local and CI use only, on HTTP at
  `http://localhost:8180`; the caught mail is at `http://localhost:8025`. The deployment at
  `id.subzerodev.com` is [`deploy/identity-provider`](../../deploy/identity-provider/README.md).
- `tests/smtp-relay.compose.yml`: a test-only SMTP relay in front of the mail catcher that can refuse
  a message or drop its reply, for the mail-fault suite (S17). It is started beside
  `docker-compose.yml` with a second `-f`, and nothing under `deploy/` uses it.
- `realm/members.json`: the member realm as code. It holds the realm settings, the signing keys
  (ES256 only), a username-only user profile, the passkey and recovery-code required actions, the
  browser flow, the stored-event settings, the session lifetimes, the mail server, and the clients.
- `realm/operators.json`: the operators realm as code (see *The operators realm*). It follows
  `members.json` in everything but its clients (`dashboard`, the licensing server's `licensing`, the workflows server's `workflows`, the chat login proxy's `chat`, the assistants' `claude`,
  `chatgpt` and `codex`, the unattended `n8n`, and the owner's `game-owner`), its one client
  scope, `dashboard:read`, and its email, which stays Keycloak's stock one.
- `realm/academy.json`: the academy realm as code (see *The academy realm*).
- `themes/subzerodev` and `keycloak.Dockerfile`: the email theme and the Keycloak image that carries
  it (see *The enrolment email*). `docker-compose.yml` builds Keycloak from that file.
- `src/invite-service.ts` and `Dockerfile`: the invitation service, which consumers call to invite
  a member in one step (see *The invitation service*).
- `src/cli.ts`: `configure` makes a Keycloak match the definitions, then checks them. `check`
  reports every difference that matters for sign-in safety. Both take every realm, or one with
  `--realm NAME`; outside a test target `configure` needs the realm named (see *Run it*). `invite` and `reset` enrol a member and start one again (see *Enrolment and
  reset*). `jwks` prints the published key set for pinning at the edge. These three act on `members`
  unless `--realm operators` is given. `backup` dumps the database, which holds every realm;
  `restore` puts a dump back and `end-sessions` ends every session after it (see *Restoring the
  realm (owner only)*).

## Sign-in

The browser flow is `members-browser`: a username, then either a passkey or a recovery code.

```text
0 auth-username-form REQUIRED
0 flow:members-browser-credential REQUIRED
1 webauthn-authenticator-passwordless ALTERNATIVE
1 auth-recovery-authn-code-form ALTERNATIVE
```

A username with no usable credential gets an error page. It never reaches a set-up page, so
knowing a username is not enough to enrol a credential on that account. This is the "fixA"
correction from the G1 recovery spike.

`check` fails if any of these hold:

- the flow has a different shape, or is not the realm's browser flow;
- any client in the realm overrides the browser flow;
- a client the definition does not name receives the game audience;
- a published key is anything other than EC P-256 ES256;
- a realm setting in the definition has another value: the session lifetimes, the enrolment-link
  lifetime, the passkey policy,
  brute-force detection, and the mail server (the mail password is never compared, because Keycloak
  never returns it);
- a required action is enabled that the definition does not list;
- the stored-event settings differ from the definition (see *Security events*);
- a service account holds roles other than the ones the definition grants it, or any role at all when
  the definition grants it none (`n8n`);
- the realm brokers any identity provider, such as GitHub.

## Enrolment and reset

Enrolment is by invitation only (decided 2026-11-27). The owner creates the account and Keycloak
emails it a link:

```powershell
npm run cli -- invite USERNAME --email ADDRESS --state DIR
```

The address is admin-only: no member can see or change it, and no token carries it. The link opens
on "Perform the following action(s)", registers a passkey, then shows the recovery codes, and ends on
"Your account has been updated." The account holds no credential until the member follows the link,
and the link works once. It lasts 24 hours (S19, decided 2026-12-03), however it is sent: every link
the CLI sends asks for `LINK_LIFESPAN_SECONDS` (`src/members.ts`), and `configure` makes the same value
each realm's lifetime for links an administrator sends from the console. A member whose link ran out
gets a new one through `resend`. `invite` refuses a username that exists, and a username with an unfinished
invitation or reset, naming that operation. It keeps the address in lower case, as Keycloak does.

Creating the account and sending the email are two admin requests, and neither can be taken back
once Keycloak has carried it out. So `invite` never deletes the account it made (decided
2026-11-29), and it is a journalled operation like `reset` (decided 2026-12-03, S16; see below). Its
record is written before the create, with salted fingerprints of the username and address and no
account yet; the account's id is written once Keycloak names it. It reports how far it got:

- **Accepted** (exit 0): Keycloak took the email for sending. That is not proof it reached the
  inbox.
- **Refused or not sent** (exit 1): Keycloak answered 4xx to the email (a disabled account, no
  address), or the request never went out. No link is out and the account holds no credential. Once
  the cause is fixed, `resend ID` sends the link to the same account.
- **Unknown** (exit 1): Keycloak answered 5xx, or the answer was lost after the request went out. A
  link may be on its way and names this account. Find out before acting: `resend` asks for a second
  link alongside it. Every SMTP failure lands here, a refusal included: Keycloak answers a refused
  message and a lost SMTP reply with the same 500, and only the second may have delivered a link
  (decided 2026-12-03, S17).
- **Creation unknown** (exit 1): the create's answer was lost, was 5xx, or had no Location naming a
  user of the realm. The operation stays at `create`. An account may exist under the username;
  nothing was mailed to it, deleted or taken over. `resume ID --username USERNAME --email ADDRESS`
  continues it: the two are checked against the record's fingerprints, since the record holds
  neither. When no account has the username, the create is sent again. When one has it with the
  same address, `resume` names its id and adopts nothing; the owner checks it and runs
  `resume ID --account UUID`, which is checked against the fingerprints too. An account with the
  username and another address stops the operation, and nothing is done to that account.
- **Create refused** (exit 1): Keycloak answered 4xx to the create. Nothing was made and the
  operation is stopped.

When a member has lost their passkeys and their recovery codes, the owner resets them:

```powershell
npm run cli -- reset USERNAME --state DIR
```

`reset` removes every credential, ends every session, and revokes every client's grant, which ends
the offline sessions too. It then sends a new link to the address on the account. The account is
kept, so the member keeps their subject: the `sub` the edge and game-service know them by.

A reset is several admin requests that each commit on their own, so it is a journalled operation
(decided 2026-11-30). `DIR` (or `IDP_STATE_DIR`) is a state directory outside the repository; the
journal in it holds one record per operation: the account's id, salted fingerprints of its username
and address, the phase, and what was found and removed. It never holds a token, passkey, code,
address or link. The record is written before the first request and again after each step:

1. **disable**: the account is disabled and read back disabled, so nothing signs in or enrols while
   the rest happens;
2. **revoke**: every session is ended, then every client grant and every credential is removed, and
   the account is read back with none left and still disabled. A 404 counts as removed only once the
   account is read back present and the thing is no longer listed;
3. **enable**: the account is enabled again (if it was before) and read back enabled;
4. **mail**: one enrolment email is asked for. The attempt is recorded as sending before the request
   and as `acknowledged`, `rejected`, `unknown` or `not-attempted` after it, as for `invite`.

`reset` prints the operation id. When it is interrupted (a crash, a lost answer, a journal write that
fails), it exits 1 and the record says where it stopped; nothing re-enables the account until the
revocation has been read back. Three more commands act on an operation by its id:

```powershell
npm run cli -- status [ID] --state DIR
npm run cli -- resume ID --state DIR
npm run cli -- resend ID --state DIR
```

- `status` shows the record and what the account looks like now, and changes neither. With no id it
  lists the journal.
- `resume` continues an unfinished operation from its record. It never sends a second email: when
  the record shows an attempt whose outcome was lost, it reports it as unknown. `--username` and
  `--email`, or `--account`, are taken only for an invitation still at `create`.
- `resend` is for an operation waiting on enrolment. It removes nothing; it looks at the account and,
  while nothing has been enrolled, asks for one more email. A second link is valid alongside the first.

A new email invalidates nothing (decided 2026-12-03, #427). After a `resend` or a `reset`, an earlier
link to the account, and a registration already opened from one, keep working until the link's 24
hours run out; then Keycloak refuses them. Every link goes to the one address on the account, so an
earlier link is in the same mailbox as the new one.

Before any email the account is looked at. The operation stops, and does nothing more, when the
account is gone, its address has changed, it was disabled after the reset enabled it (a suspension is
never undone), or only one of a passkey and recovery codes was registered. It completes when both are
registered again. An operation acts only on the Keycloak instance, realm and account its record names;
`--realm` on `resume` or `resend` is refused when the record names another. A new `reset` refuses
while an earlier reset or invitation on the account is unfinished, and refuses an account that is
already disabled. A lock file per account keeps two commands sharing one state directory from running
at once; an invitation also holds one for its username until it starts, and one for itself, so it and
a reset of the account it made never run at once. The locks do not serialize another state
directory, another machine, or the Admin Console. A record written before invitations were
journalled has no kind and is read as a reset.

**One writer** (decided 2026-12-03, #430). Only the owner runs these commands, from one machine with
one state directory. While `status` lists an operation on an account as unfinished, make no Admin
Console change to that account. A second operator, or a second state directory, is not supported.

**A lost state directory** loses the records, not the accounts. Start a new one, then look at each
account an operation was running on in the Admin Console:

- enrolled (a passkey and recovery codes): nothing to do;
- enabled, with no credentials or only one of a passkey and codes: `reset` it from the new
  directory, which sends one link;
- disabled by an interrupted reset: `reset` refuses a disabled account, since it cannot tell this
  from a suspension. Once sure it is not a suspension, enable it in the Admin Console and `reset` it;
  the reset disables it again and redoes the revocation.

These commands exit 0 when nothing waits on the owner (the email was accepted, or the member enrolled)
and 1 when something does.

Every admin request these commands make, the token request included, has a 30-second deadline that
covers reading the whole answer (decided 2026-12-03). A Keycloak that takes the connection and never
answers ends the command instead of holding it. A read is retried up to three times after a `503`, a
`429` or a dropped connection, with jittered waits that honour `Retry-After` up to 5 seconds; a read
that times out is not retried, and a failed read changed nothing. A change is sent once and never
retried, because Keycloak's admin API has no idempotency key. A change that times out or loses its
connection is a lost answer: `invite` reports it as unknown, and `reset` notes the step's outcome as
unknown in its record and stops there for `resume`.

Neither command is reachable from sign-in. The browser flow still refuses a username with no
credential.

What a link does once another is out, once it is used, and after a reset was observed on
`quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332`,
the image `docker-compose.yml` pins (S18, `tests/links.test.ts`). An upgrade that changes any of it
fails that suite. These are Keycloak's behaviours, and the owner accepted them on 2026-12-03 (#427),
bounded by the link's 24 hours:

- **Two links out** (an `invite`, then a `resend`): either link enrols, in either order. Using one
  does not spend the other. The other, followed after the account has enrolled, asks again for a
  passkey and codes, registers a second passkey beside the first and replaces the recovery codes. Both
  passkeys sign in as the account.
- **A used link** is refused when it is followed again: a 400 page, "Action expired. Please continue
  with login now.", and nothing is registered.
- **A link from before a reset** is accepted once the reset has re-enabled the account. An invitation
  link left unspent while the member enrolled through another still enrols after a `reset` of that
  account, and whoever follows it signs in as the account. The reset does not stop it; the link
  stops working when its 24 hours run out (#427).

What a `reset` does to something a member already has under way was observed on the same image (S20,
`tests/races.test.ts`):

- **A passkey registration already open.** A member follows a link and stops on the passkey
  registration page; the reset runs to the end. The registration, submitted afterwards, is accepted:
  it goes on to the recovery codes, ends on "Your account has been updated.", and its passkey signs
  in as the account. The reset cannot tell this from enrolment through its own link: `status` reads
  the enrolment as complete. A passkey the member held before the reset stays refused. The reset's
  guarantee does not cover a registration opened before it; the link it was opened from stops
  working when its 24 hours run out (#427).
- **Offline refreshes racing the revocation.** Refreshes from `game-cli` offline sessions succeed
  while the reset runs until the account is disabled (14 to 20 accepted per run, over four
  sessions); every refresh after that is refused, including a burst sent as the record reaches
  `revoke`. Once the reset is complete, no token any of those sessions was given refreshes: not the
  originals, and not one a racing refresh returned. Removing the `game-cli` grant is what ends them.
  The logout does not end offline sessions, and the disable alone does not either, since the reset
  enables the account again.
- **The disable keeps the grant removal clear of refreshes.** With the account left enabled, a
  refresh that lands while the grant is being removed can make Keycloak answer 500 to the removal
  (an optimistic-lock failure on the offline client session; seen in each run with the disable
  skipped). With the account disabled first, as the
  reset does, the refreshes are refused before they write anything. A 500 there would leave the
  record at `revoke` for `resume`.

What a link does across its own expiry was observed on the same image (#431,
`tests/near-expiry.test.ts`), for an invitation and for a reset, in both realms:

- **Opened before it expires, continued after.** A link opened on "Perform the following
  action(s)" and continued once it has expired is refused: the sign-in page, "Action expired. Please
  start again.", and nothing is registered. Keycloak checks the link again at that step.
- **A passkey registration open as it expires.** A member who reached the passkey registration page
  inside the lifetime and submits it afterwards keeps the passkey: Keycloak stores it, then refuses
  the recovery codes step that follows (400). The account is left with a passkey and no recovery
  codes. The operation reads that as a partial enrolment and stops for the owner, and `resend` sends
  nothing. The passkey alone signs in, in both realms. The stop is decided (2026-12-03): the owner
  looks at the account and either leaves the passkey or runs `reset` to remove it and send a new
  link. Nothing removes it automatically.

Keycloak sends the mail through the realm's mail server. In compose and CI that is the mail catcher.
In production it is Resend over SMTP, from a verified `subzerodev.com` domain; the Resend API key is
`IDP_SMTP_PASSWORD` and is never in the definition. `configure` refuses when the definition asks for
SMTP authentication and no password is set, because every run writes the mail settings, and a run
without the password would erase it.

## The enrolment email

Every enrolment link, from `invite`, `resend`, `reset` or the invitation service, arrives in the
members realm's own email theme, [`themes/subzerodev`](themes/subzerodev/email) (decided 2026-12-20,
`design/90-decisions.md`). Keycloak's stock email spoke to an administrator and printed
`requiredAction.webauthn-register-passwordless`, a key its base theme never names. This one welcomes
the member, gives their username (they type it at every sign-in), explains each step the link asks
for, says when the link runs out, links back to the site the account is for, and tells someone who did not expect it to ignore it. A plain-text
part carries the same words and the link on a line of its own.

Keycloak cannot tell an invitation from a reset when it renders the email, so one template serves
both, and the reset gets one line of its own. The brand it welcomes the member to is not in the theme
(Platform names no product): the realm overrides `brandName` and the subject from `IDP_EMAIL_BRAND`,
and the home link from `IDP_EMAIL_HOME_URL` (`localization` in `realm/members.json`), which
`configure` writes and `check` compares. A realm with no home link shows none. Every other word is in
[`messages_en.properties`](themes/subzerodev/email/messages/messages_en.properties); the layout and
its colours are in `html/template.ftl`, which wraps every HTML email the realm sends. The realm is not
internationalised, so the email is in English only.

[`keycloak.Dockerfile`](keycloak.Dockerfile) is the pinned stock image plus the theme. It is built and
published as `platform-identity-keycloak` by `container.yml`; the deployment runs it once
`deploy/identity-provider/compose.yaml` pins its digest. `emailTheme` in `realm/members.json` selects the theme, so a new realm or
a `configure` turns it on and `check` names a realm that has another. Changing the wording is a change
to the properties file, a new image, and a new digest in `compose.yaml`.

## The invitation service

A consumer's admin page approves a member request in one step through the invitation service
(decided 2026-12-20, `design/90-decisions.md`), so the owner runs no command for it.
[`src/invite-service.ts`](src/invite-service.ts) is the `invite`, `resume` and `resend` operations
above behind three routes, and its header lists them and what each answers. It runs from this
directory's `Dockerfile` (`node src/invites.ts`; the environment is in [`src/invites.ts`](src/invites.ts)),
signs in as its realm's `invite-service` client, and keeps its journal on a volume.

- **One realm per service.** `INVITE_REALM` is `members` (also when unset) or `academy`; anything
  else, `operators` included, stops the process. A second realm is a second service with its own
  secrets, journal volume and daily limit. A journal record of another Keycloak, realm or kind stops
  the start, stops every later start and resend, and is refused wherever it is read, the read under an
  operation's lock included. `owner.json` in the state directory names the Keycloak and realm from the
  first start, so a second realm's service cannot share even an empty volume. A service moved to
  another Keycloak address needs a new state directory.
- **Liveness and readiness.** `/livez` says the process runs. `/readyz` answers `200` only when the
  client secret gets a token whose account can see and create accounts in the realm, and `503`
  otherwise, saying nothing more. Neither needs the caller's secret.

- **One invitation per caller key.** The caller names each invitation by its own request id. The same
  id again continues that invitation: an unconfirmed create is resumed and an email Keycloak refused
  is asked for again. An email whose answer was lost is not sent again; the caller's explicit
  `resend` asks for one alongside it, as `resend` above does.
- **The username comes from the address**: its local part, lower case, without a `+tag`, with 2 to 99
  added when it is taken. It is never stored.
- **What a caller can do**: start, continue and resend invitations in the service's realm, up to
  `INVITE_DAILY_LIMIT` new ones in any 24 hours. Not read, reset, disable or delete an account. The
  service account itself holds `manage-users`, since Keycloak has no create-only role.
- **The owner's part is the stops**: a lost create answer (`resume ID --account UUID` from the CLI,
  pointed at the service's state directory), a partial enrolment, an account with the username and
  another address. The service answers these as `unknown` or `failed` with the reason.

While the service is deployed it is the one writer for member invitations: the CLI keeps `reset`,
operator invitations and its own state directory, and does not run `invite` for members.

## Account actions

A signed-in member manages their own credentials through Keycloak's application-initiated actions:
the client adds `kc_action=<action>` to an authorization request, and the action runs after the
member signs in. There is no SSO step in the flow, so every action needs a full sign-in first.

| `kc_action` | What it does |
|---|---|
| `webauthn-register-passwordless` | adds a passkey |
| `CONFIGURE_RECOVERY_AUTHN_CODES` | replaces the recovery-code set; the old codes stop working |
| `delete_credential:<credential id>` | asks the member to confirm, then deletes that credential, the last one included (#432) |

These three are the only required actions the realm enables. Keycloak enables others by default,
and a signed-in member can start any enabled one: `UPDATE_PASSWORD` gives a passkey member a
password credential. `configure` disables every action the definition does not list, and `check`
fails on any that is enabled.

Sign-out is the OIDC logout endpoint with the refresh token, or token revocation. Either ends the
session at Keycloak, and its refresh token is then refused. Refresh tokens rotate: a reused one is
refused and ends the session. An access token already issued stays valid at the edge until it
expires, because the edge validates tokens locally against the pinned key set and does not ask
Keycloak. D9 (decided 2026-11-27) sets the access-token lifetime to 5 minutes.

The realm's clients include:

- `game-cli` is the native game client. It is public, uses PKCE S256, and its redirect is the
  loopback `http://127.0.0.1/callback`, which matches on any port. Its access tokens carry the game
  audience. They carry no email and no name.
- `authoring-assistant` is the client a member's own AI client signs in through, to author
  campaigns over MCP. It is public, uses PKCE S256 and asks for consent. Its tokens carry the
  authoring audience and never the game one, so only the authoring service accepts them. The member
  types this client id when adding the connector.
- `adventures` is the Adventures site. It is confidential and also uses PKCE S256. Its tokens carry
  the adventures audience and never the game one, so the edge refuses them. Keycloak generates its
  secret, which is never in the definition; whoever deploys the site reads it through the admin API.
- `identity-recorder` reads the realm's stored events (see *Security events*). It is confidential,
  has only a service account, and signs no member in.

## Security events

The realm stores user events and admin events, with admin-event representations, for an explicit
list of types: sign-ins, code exchanges, refreshes, logouts, revocations, credential changes and
removals, account deletion, lockouts, and their errors. The list is the complete set: `check` fails
on a defined type that is not stored and on a stored type that is not defined. Both expiries are
30 days, a test-only value; retention is not decided. The admin-event expiry is a realm attribute,
`adminEventsExpiration`, because Keycloak's `/events/config` does not carry it.

These are the settings the identity-restore recorder (`workloads/identity-restore`) requires before it
calls a window of events complete. `identity-recorder` is the client it would run as. Its service
account holds `view-events` and `view-realm` and nothing else, and its token carries no scopes.
It can read events, admin events, the event settings and the realm. It is refused users,
credentials, clients and any change to the event settings.

Its own token request is a `CLIENT_LOGIN` event. The recorder uses that event to prove event
storage was on and had committed past the end of each window.

## Backup

```powershell
npm run cli -- backup --out D:\backups\members.dump
```

This runs `pg_dump --format=custom` in the compose `db` container and writes the dump. Beside it,
it writes `<dump>.meta.json` with `startedAtMs`, `finishedAtMs`, `sha256` and `bytes`. That sidecar is
the format the identity-restore workload's `verifiedMeta` reads. `startedAtMs` is read before the
dump starts, because a restore replays events from that time. It prints only the path, the size and
the hash.

To back up the deployed stack from the operator's machine, name its Docker engine:

```powershell
npm run cli -- backup --out D:\backups\members.dump --docker-host ssh://USER@HOST
```

`--docker-host` (or `IDP_DOCKER_HOST`) is passed to every `docker` command as `-H`: finding the `db`
container, the dump, and reading the database's clock. The dump streams over that connection and is
written only on the operator's disk; nothing is left on the host, and the deployment is not changed.
Because the dump is timed by two clocks, `startedAtMs` is the earlier of the operator's clock and the
database's before the dump, and `finishedAtMs` the later of the two after it, so a skew between the
machines widens the replay window and never opens a gap. A clock that cannot be read fails the
backup like a failed dump. An `ssh://` host needs SSH access to an account that can run `docker` on
it; the deployment's runbook is in [`deploy/identity-provider`](../../deploy/identity-provider/README.md).

The dump is a secret: it holds the realm's private signing keys, client secrets and every member's
credentials. So `backup`:

- refuses a path inside the repository;
- never overwrites a dump or a sidecar;
- deletes the partial file and writes no sidecar when the dump command fails or writes nothing;
- creates both files with mode 0600. Windows ignores that mode, so on Windows the directory's own
  permissions are the only protection.

`IDP_COMPOSE_PROJECT` names the compose project (default `identity-provider`). Any other dump
command goes after `--`: `backup --out FILE -- pg_dump ...`; it runs as given, so `--docker-host` is
refused with it. How long dumps are kept is not decided, and nothing here deletes one.

## Restoring the realm (owner only)

R1 was split on 2026-11-30 (`design/g3/90-decisions.md`): while the owner is the only member, a restore
puts a dump back and the owner repairs what it revived by hand. Once anyone else has enrolled, a
restore needs the removals record and its replay in
[`workloads/identity-restore`](../identity-restore/README.md); this procedure is then not enough.

A dump is the realm as it was when it was taken. Putting it back revives everything removed since:
a passkey the owner deleted, a recovery code already used, a session signed out of, and every
refresh token, offline ones included. Anything created since is lost. So:

1. **Take a backup of the current state** first, if the database still answers, so the restore can
   itself be undone.
2. **Stop Keycloak**: `docker stop identity-provider-keycloak-1` (with `-H ssh://USER@HOST` for the
   deployed stack). Its restart policy is `unless-stopped`, so it stays stopped.
3. **Restore:**

   ```powershell
   npm run cli -- restore --from D:\backups\members.dump --docker-host ssh://USER@HOST
   ```

   `restore` takes only a dump `backup` wrote: its size and sha256 must match the sidecar. It
   refuses, and sends nothing, while the stack's Keycloak runs. The dump streams to `pg_restore
   --clean --if-exists --single-transaction` in the `db` container, so nothing is written on the
   host and a failure leaves the database as it was. It needs no admin credentials.
4. **Start Keycloak**: `docker start identity-provider-keycloak-1`, and wait until it is healthy.
5. **End every session**: `npm run cli -- end-sessions` (every realm that exists; `--realm NAME` for one). It
   sets each realm's `notBefore` to now, so Keycloak refuses every token issued before it, and logs
   out every session. Members sign in again; no credential changes.
6. **Check**: `npm run cli -- check`, and `configure --realm NAME` for a realm it reports drift in.
7. **Re-apply what the dump revived**, by hand in the account console: delete any passkey removed
   since the backup, and regenerate the recovery codes if any was used since.
8. **Re-pin the edges** if the members signing key was rotated after the backup: the dump brings
   back the old key set, so pin `npm run cli -- jwks` on every edge and redeploy it.

Steps 5 to 8 need admin access, through the session route on the deployed stack
([`deploy/identity-provider`](../../deploy/identity-provider/README.md)).

This was rehearsed on 2026-11-30 against a disposable local stack under its own compose project,
with a synthetic member. After the backup the member signed out, used recovery code #1 and had its
passkey deleted, and a second member enrolled. `restore` refused while Keycloak ran, then restored
with it stopped. Before `end-sessions`, the passkey was back and an offline refresh token issued
before the backup refreshed; the second member was gone. After `end-sessions` that token was
refused, the deleted passkey still signed in and code #1 was asked for again, which is why step 7
exists. Deleting the passkey again stopped it signing in. No production realm has been restored.

### The academy realm after a restore

No removals record covers the academy realm yet, so until it does (only the owner may be invited
meanwhile) a restore follows these steps for it, besides the ones above. They have not been
rehearsed.

1. Before Keycloak is reachable, keep the proxy and tunnel stopped. Restore the database, start
   Keycloak, and in an admin session disable the `academy` realm. Stop `invites-academy`.
2. `end-sessions --realm academy`, then `check --realm academy` (which reports the realm disabled),
   and compare both client secrets with the stored ones.
3. Review every restored account against the Academy's records of who has access and which subjects
   it revoked. Delete what should not exist. An account that cannot be confirmed stays disabled.
4. `reset USERNAME --realm academy --state DIR` for each account that remains. This removes restored
   passkeys and codes. It does not prove that deleted identities stay removed; step 3 does, only as
   far as its records go.
5. Wait 24 hours after the last link sent before the backup was restored, since a restore does not
   end unused links. Then enable the realm and start the service.

The invitation journal is not rolled back. A request key may then report an account the restored
database lacks; the owner takes a new access request for that person.

## Rotating the members signing key

Every edge that terminates member tokens pins the realm's key set and fetches nothing from it
([game-edge README](../game-edge/README.md#the-issuer-and-what-the-edge-fetches)); today that is
game-api's edge, through `GAME_API_TOKEN_JWKS` ([deploy/game-api](../../deploy/game-api/README.md)).
So a rotation puts the new key on every pinning edge before Keycloak signs with it. `configure`
plays no part in it: it never creates, replaces or reorders keys. The steps are on the realm's
*Realm settings → Keys → Providers*:

1. **Add the new key, passive.** Add an `ecdsa-generated` provider, curve P-256, with *Active* off,
   *Enabled* on, and a priority above the current provider's. Keycloak publishes a passive key on the
   certs endpoint but signs nothing with it, and `check` passes with both keys.
2. **Pin both.** `npm run cli -- jwks` now prints both keys. Set that as each edge's key set and
   redeploy each edge.
3. **Switch the signer.** Turn *Active* on for the new provider and off for the old one. New tokens
   carry the new `kid`. Tokens signed with the old key keep working, because every edge still pins it.
4. **Retire the old key.** Wait until no token signed with it can still be presented: more than the
   5-minute access-token lifetime (D9) after the switch. Then pin only the new key on each edge,
   redeploy, and turn *Enabled* off for the old provider, which takes it off the certs endpoint. Delete
   that provider once it is disabled. `configure` and `check` pass afterwards, and nothing recreates
   the original `es256` provider.

The order is the safety. An edge that does not yet pin the new key answers `401 CredentialRejected`
to every token signed with it, so switching before step 2 reaches every edge locks every player
out. Retiring too early refuses the old key's tokens that have not yet expired.

This was rehearsed on 2026-11-30 against a disposable local stack: Keycloak from this compose
file under its own project name, the edge image built from this repository in Terminate mode, and synthetic members
minted by `tests/support/mint.ts`. Every step behaved as described, including a control that kept an
edge pinned to the old key only, which refused the first token signed with the new key. No
production key has been rotated.

## Run it

```powershell
$env:KC_BOOTSTRAP_ADMIN_PASSWORD = "<a test-only password>"
```

```powershell
docker compose -p identity-provider -f docker-compose.yml -f tests/smtp-relay.compose.yml up -d --wait
```

```powershell
npm ci
```

```powershell
npm run cli -- configure
```

```powershell
npm test
```

```powershell
npm run cli -- jwks
```

These variables set the connection:

| Variable | Default |
|---|---|
| `KC_BASE_URL` | `http://localhost:8180` |
| `KC_BOOTSTRAP_ADMIN_USERNAME` | `bootstrap-admin` |
| `KC_BOOTSTRAP_ADMIN_PASSWORD` | required |

To override any `${NAME}` in a realm file, set `IDP_NAME`, for example `IDP_GAME_AUDIENCE`. The
realms share the names they have in common, so one setting covers them all. Every default in `values`
is test-only, including these:

- `IDP_WEBAUTHN_RP_ID` is `localhost`. In production it is exactly `id.subzerodev.com`.
- `IDP_SMTP_HOST`, `IDP_SMTP_PORT`, `IDP_SMTP_FROM`, `IDP_SMTP_SSL`, `IDP_SMTP_STARTTLS`,
  `IDP_SMTP_AUTH`, `IDP_SMTP_USER` and `IDP_SMTP_PASSWORD` point at the compose mail catcher, with no
  authentication. In production they point at Resend.
- `IDP_EMAIL_BRAND` is `SubZeroDev Test`. In production it is `SubZeroDev Adventures`.
- `IDP_EMAIL_HOME_URL` is `https://site.identity-provider.test/`. In production it is
  `https://adventures.subzerodev.com/`.
- `IDP_DASHBOARD_REDIRECT` is `http://localhost:4400/auth/callback`. In production it is
  `https://dashboard.subzerodev.com/auth/callback`.

**Production.** A test target is `KC_BASE_URL` unset, or a loopback host on port 8180. Anything
else, an SSH tunnel on another port included, is production, so never tunnel to a production Keycloak
on local port 8180. There, `configure` needs `--realm NAME` or `--all-realms`, and every value the
selected realms use must come from a non-blank `IDP_NAME`, the SMTP password included; the only
defaults kept are those a realm file lists in `productionDefaults`. Every value given must be well
formed (`productionProblem` in `src/realm.ts`): redirects, home links and audiences are exact HTTPS
URLs with no wildcard, fragment or userinfo (the native client's loopback callback apart), and the
academy's redirect is on `academy.subzerodev.com`. Every selected realm is validated before the first
request, so a missing or malformed value changes nothing. `check` asks for the same values, the mail
password apart, so it never passes a realm against a test default.

The session lifetimes are not placeholders. They are D9 (decided 2026-11-27): a 5-minute access
token, a 2-hour idle and 10-hour maximum SSO session, and a 30-day idle offline session with no
maximum. Only `game-cli` can ask for an offline session (`offline_access` is its optional scope).

`configure` is idempotent. It creates the realm when the realm is absent. When the realm exists,
`configure` reconciles its settings, user profile, required actions, clients, mappers and client
scopes. It never replaces signing keys. It never rebuilds a live browser flow in place: when the
flow has drifted, `configure` refuses.

## The operators realm

The people who run the platform sign in on a realm of their own, `operators` (decided 2026-11-27),
so no operator account is a member account and no member token is accepted by an operator tool. It
has the members realm's settings: invite-only enrolment, a passkey or a recovery code and nothing
else, the D9 access-token and SSO lifetimes, the same events and the same signing-key policy. Its
browser flow is `operators-browser`, of the same shape as `members-browser`. It brokers no identity
provider: there is no GitHub sign-in, and `check` fails on any.

Its own client is `dashboard`: confidential, standard flow only, PKCE S256, no offline session, and
no game audience. Keycloak generates its secret; the secret is never in the definition and is read
through the admin API by whoever deploys the Dashboard, which signs in here since S37.

`licensing` is how the SubZeroDev licensing server signs its operators in (decided 2026-12-18). It is
`dashboard`'s shape: confidential, standard flow only, PKCE S256, no consent and no offline session,
`basic` as its only scope and no optional one, so it never receives the MCP or the game audience. Its
redirect is the fixed `https://licensing.subzerodev.com/sign-in/callback`; it is not a placeholder
because the server has one deployment. Keycloak generates its secret, which is never in the
definition. After `npm run cli -- configure`, the owner reads the secret through the admin API and
enters it, with the issuer `https://id.subzerodev.com/realms/operators` and the client id `licensing`, on
the licensing server's `/settings` page. The server matches the operator by the token's `sub`.

`workflows` is how the owner signs in at `https://workflows.subzerodev.com` before its server lets them
reach n8n (decided 2026-12-26). It is `licensing` with another fixed redirect,
`https://workflows.subzerodev.com/sign-in/callback`. `deploy/identity-provider/workflows-client-session.json`
creates it and saves its secret. It is not `n8n` below, which is a service account and signs nobody in.

`chat` is how the owner signs in to the login proxy in front of the agent pages of
`https://chat.subzerodev.com` (decided 2026-12-27). It is `licensing` with another fixed redirect,
`https://chat.subzerodev.com/oauth2/callback`. `deploy/identity-provider/chat-client-session.json` creates it
and saves its secret. Its tokens carry no address, so the proxy admits the owner by the token's `sub`, and
it must send PKCE S256. Every operators account can sign in to the client; the proxy's list of admitted
subjects is what limits the chat pages to the owner.

`game-owner` is how the owner reaches game-service (decided 2026-12-04, G4 S12). It is public,
standard flow only, PKCE S256, asks no consent and holds no offline session, and its redirect is the
loopback `IDP_GAME_CLI_REDIRECT`, as for members' `game-cli`. It is the only operators client whose
access tokens carry the game audience, `IDP_GAME_AUDIENCE`, the same value members uses, so
game-service accepts the owner's token under its one audience and matches the owner by this issuer
and the operator's subject. `check` fails if any other operators client names that audience.

```powershell
npm run cli -- invite USERNAME --email ADDRESS --realm operators --state DIR
```

### Assistant clients and the MCP audience

An assistant (Claude, ChatGPT, Codex) reaches the Dashboard's MCP endpoint as the operator, with a token from
this realm (decided 2026-12-03, `design/g3/90-decisions.md`). Each assistant has a pre-registered public
client of its own; no client registers itself (the realm allows no dynamic registration).

| Client | Redirect URIs |
|---|---|
| `claude` | `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback` |
| `chatgpt` | `https://chatgpt.com/connector_platform_oauth_redirect` |
| `codex` | `http://127.0.0.1/callback` |

All three are standard flow only with PKCE S256 required: no implicit flow, no password grant, no
service account, no device or CIBA grant, and no secret. Each asks the operator's consent, which
Keycloak stores as a grant, and each may ask for one optional scope, `dashboard:read`. The redirects
are the vendors' own callbacks, so they are literal in the definition and the same in every environment.
Codex (decided 2026-12-08) is a native client: it listens on the loopback, so `codex` registers the
port-less `http://127.0.0.1/callback`, which Keycloak matches on any port (RFC 8252 §7.3), and the
operator pins Codex's listener to that path with `callback_url`. Codex otherwise asks for every scope
discovery lists, which this realm refuses as `invalid_scope`, so its server entry names `dashboard:read`
as its only scope.

`dashboard:read` is the only way to the MCP audience. It is in the token's `scope` claim, and its
audience mapper adds `IDP_DASHBOARD_MCP_AUDIENCE` (production `https://dashboard.subzerodev.com/mcp`,
locally `http://localhost:4400/mcp`) to the access token only, never the ID token. The scope is no
realm default, and only the assistant clients and `n8n` hold it. `check` fails if another client holds it, or
if any other client or scope names that audience in a mapper of its own; `dashboard` asking for it
gets `invalid_scope`.

No operators client can hold an offline session: the built-in `offline_access` scope is deleted from
the realm (`absentClientScopes`). Discovery does not list it, so an assistant that adds it when it is
advertised does not, and a request for it gets `invalid_scope`. An assistant's refresh token belongs
to the operator's SSO session (2-hour idle, 10-hour maximum) and is rotated on every use. Ending that
session ends the connector: revoke it in the admin console (the user's sessions), sign the operator
out, or `reset` them, and the next refresh is refused. The operator then signs in again with a
passkey, because the operators browser flow keeps no cookie sign-in.

Discovery needs no credentials: `/realms/operators/.well-known/openid-configuration` and
`/.well-known/oauth-authorization-server` under the issuer are public through the deploy proxy, as is
the key set. They advertise S256 and `authorization_response_iss_parameter_supported`.

On every call the Dashboard checks that the access token's `iss` is exactly the operators issuer,
its `aud` contains the MCP URL, its `scope` (or `scp`) contains `dashboard:read`, its `sub` is one it
admits (the owner, or the `n8n` service account once the Dashboard is set to accept it), its `exp` is
present and in the future, and its signature is ES256 by a key from `jwks_uri`.
The Dashboard refuses every other algorithm (its D80), so a fallback key Keycloak creates for another
algorithm cannot sign a token it accepts; `check` reports such a key.

`reset USERNAME --realm operators --state DIR` starts an operator again, as for a member. It ends
the operator's sessions by logout, so every Dashboard and assistant refresh token stops working, and
it removes each assistant's consent; `dashboard` asks none and holds no offline session.

### The n8n service account

`n8n` is how the owner's n8n reads the Dashboard's MCP endpoint on a schedule, with no operator present
(decided 2026-12-23, `design/90-decisions.md`). It is confidential and allows client credentials only: no
redirect address, and no browser, implicit, password, device or CIBA flow. Each run asks for a new token:

```text
POST https://id.subzerodev.com/realms/operators/protocol/openid-connect/token
grant_type=client_credentials  client_id=n8n  client_secret=...  scope=dashboard:read
```

The answer is an ordinary 5-minute access token for the MCP audience, with no refresh token, so no
session outlives the run and no session lifetime changed. The `scope` must be asked for: without it the
token names no audience. The token's `sub` is the service account's own id, not an operator's, and the
Dashboard admits it by that id.

It is the only operators client with a service account, and the account holds no role: its
`serviceAccountRoles` is empty, so `configure` takes off the default roles Keycloak gives a new account,
and `check` fails on any role it holds. Keycloak generates the secret, which is never in the definition.
After `configure`, the owner reads the secret and the `sub` through the admin API, at
`/admin/realms/operators/clients/<id>/client-secret` (`value`) and
`/admin/realms/operators/clients/<id>/service-account-user` (`id`), where `<id>` comes from
`/admin/realms/operators/clients?clientId=n8n`. Deleting and recreating the client changes both;
`configure` never does. To cut n8n off, regenerate its secret or disable the client; a token already
issued lasts at most 5 minutes.

## The academy realm

The Trading Academy's own identities (decided 2026-12-31,
[`design/academy-realm-plan.md`](../../design/academy-realm-plan.md)), shared with neither `members`
nor `operators`: invitation only, a passkey and recovery codes. It follows `members.json` in
everything but its clients:

- `academy` is the Academy's sign-in: confidential, standard flow with PKCE S256 only, one redirect
  (`IDP_ACADEMY_REDIRECT`), default scope `basic`, no optional scope, no mapper. A request for
  `email`, `profile` or `offline_access` gets `invalid_scope`. It has no post-logout redirect.
- `invite-service` is the academy's invitation service, with the same four roles as members'.

`IDP_ACADEMY_EMAIL_BRAND` is the name in the setup email, on the sender line, on the sign-in pages and
in the passkey prompt; `IDP_ACADEMY_EMAIL_HOME_URL` is the email's way back.

Its client list is closed. Besides what `check` compares in every realm, it reports any client but
these two and Keycloak's built-in ones, any difference in their scopes or mappers, a changed mapper on
the `basic` scope, a grant or post-logout redirect the definition does not give, a service account
holding more than its four roles and the realm's default role, and a default role that reaches
`realm-management`.

## Tests

`tests/academy.test.ts` proves the academy realm against the compose Keycloak: its sign-in and token,
each way past its closed client list, that nothing crosses to the other realms, the service's
readiness, and that a second `configure` changes no secret or key. `tests/invite-realm.test.ts` and
`tests/production-configure.test.ts` prove the one-realm service and the production rules with no
Keycloak.

`tests/sign-in.test.ts` runs against the compose Keycloak after `configure`. It proves:

- a member signs in with a passkey through `game-cli` and receives an ES256 access token whose
  `kid` is in the JWKS, whose `iss` is the realm, and whose `aud` includes the game audience;
- a sign-in through `adventures` yields the adventures audience and not the game one, and its code
  is refused without the client secret;
- a recovery code signs the member in through "try another way", and the same code is refused a
  second time;
- a passkey the member does not hold is refused;
- a username with no credential, and an unknown username, get no token;
- a username with no credential is never shown a set-up page;
- `check` passes on the configured realm, and names a client that overrides the browser flow.

`tests/enrolment.test.ts` proves enrolment and the reset:

- an invited member follows the emailed link to a passkey and recovery codes, signs in, and the
  token's `sub` is the account's id;
- a link that has been followed registers nothing the second time;
- `invite` refuses an existing username, a malformed username and a malformed address;
- `reset` keeps the account and its id and removes both credentials. The member's refresh token,
  offline token, old passkey and old recovery codes are then refused, the new link enrols the
  member again under the same `sub`, and `resume` then completes the operation;
- `reset` refuses a member that does not exist;
- `check` names a drifted SSO lifetime and a drifted mail host, and `configure` puts both back.

`tests/email.test.ts` proves the enrolment email reads as intended: the subject, a welcome, the
member's username, both steps in plain words, the expiry and the home link, in both parts; no required-action key;
and the button's link is the plain-text part's link.

`tests/invite-outcomes.test.ts` runs without Keycloak, against a local stand-in for the admin API that
can refuse a request, fail it, or carry it out and drop the connection before answering. In both
realms it proves:

- when the email is refused, or its answer is lost after Keycloak accepted it, the account and its
  id stay, `invite` answers `rejected` or `unknown`, and nothing is deleted;
- an accepted email is answered `acknowledged`, and a 5xx from the email is `unknown`;
- when the create's answer is lost, is 5xx, has no Location, or names another realm, the operation
  stays at `create` with no account, and mails, deletes and takes over nothing;
- a create Keycloak refuses stops the operation and leaves nothing behind;
- a username whose invitation is still waiting on its email is refused by a second `invite`;
- the link it sends asks for the decided lifetime, 24 hours (S19). The stand-in refuses any link
  request that asks for another, so every stand-in suite holds the CLI to it.

`tests/mail-faults.test.ts` proves the email outcomes against a real SMTP conversation (S17). The
test relay `tests/support/smtp-relay.ts` sits in front of the mail catcher, started by
`tests/smtp-relay.compose.yml` and nowhere under `deploy/`. Its mode is set on its control port
(`IDP_SMTP_RELAY_API`, default `http://127.0.0.1:8026`): it passes, refuses every recipient with
`550`, or takes the message, hands it on and closes without replying. The suite points the members
realm's mail setting at it (`IDP_SMTP_RELAY_HOST` and `IDP_SMTP_RELAY_PORT`, default `relay:2525`)
and puts the setting back with `configure` when it ends. It proves, for `invite` and for `reset`:

- a refusal and a dropped reply are both `unknown`, with Keycloak's 500 as the cause. After a
  refusal the catcher holds nothing; after a drop it holds a live link to the account, which is why
  neither can be `rejected`;
- the account keeps its id, and nothing is deleted;
- with the relay passing again, `resend` is `acknowledged` and puts exactly one new link in the
  catcher, for the same account;
- `check` is clean once the suite has put the mail setting back.

Without the relay the suite skips locally. Under CI it fails instead.

`tests/links.test.ts` pins what an enrolment link does (S18), as "Enrolment and reset" records it:

- two messages to one address are both read, oldest first, as two links to the same account;
- with two links out, either enrols, and the other still enrols afterwards, adding a second passkey;
- a used link is refused with "Action expired" and registers nothing;
- an unspent invitation link from before a `reset` enrols after it, and its passkey signs in.

`tests/link-lifetime.test.ts` pins the decided lifetime, 24 hours (S19). Without Keycloak, it proves
that both realm definitions carry it as the lifetime for links an administrator sends. Against the
compose Keycloak, it proves:

- `check` names a realm whose lifetime differs, and passes again once `configure` has run;
- with the realm set to 20 seconds, a console link (one that names no lifetime) carries 20 seconds,
  enrols inside it, and is refused after it with no credential registered;
- a link the CLI sent in the same window carries its own 24 hours and still enrols.

`tests/races.test.ts` races a `reset` against what a member already has under way (S20), as
"Enrolment and reset" records it:

- a passkey registration paused before the reset, for an invited member and for an enrolled one
  holding a second link, completes after it, signs in, and reads as a complete enrolment; an
  enrolled member's earlier passkey stays refused;
- refreshes from eight offline sessions, four in a loop and four sent at `revoke`, are refused once
  the reset is complete, with every token any of them returned.

The realm rotates refresh tokens and allows no reuse, and Keycloak ends an offline session whose
token is presented twice. So each racing session sends only the token it was last given, and the
final check tries the newest token first. Sharing a token between racers ended the sessions without
the reset, and the test passed with the reset doing nothing. With the grant removal skipped, the
refresh test fails.

`tests/near-expiry.test.ts` uses a link across its own expiry (#431), as "Enrolment and reset"
records it. A day is too long to wait in a test, so each link is sent as the CLI sends one but with
a `lifespan` of 15 seconds; the token differs only in its expiry. For an invitation and for a reset,
in both realms, it proves:

- a link opened before it expires and continued after is refused with "Action expired. Please start
  again." and registers nothing;
- a passkey registration opened before expiry and submitted after stores the passkey, the recovery
  codes step answers 400, `resend` stops on the partial enrolment without sending, and the passkey
  signs in.

`tests/invite-coordinator.test.ts` runs the journalled `invite` against the invite-outcomes
stand-in. In both realms it proves:

- the record is written before the create and holds no username, address, token or link; a failing
  first write sends nothing;
- a crash after every journal write, and a failed journal write after every step, are finished by
  `resume` in a fresh process with one account, one create and the same id;
- a lost, hung or 5xx create answer leaves the operation at `create`; `resume` with the username and
  address names the account and adopts nothing, creates again only when no account has the username,
  and stops on one with another address; `--account` is refused for a missing account, another
  user's, or one with another address, and accepted for the invitation's own;
- `--username`, `--email` and `--account` are refused for a reset and for an invitation past `create`;
- an `invite` or a `reset` is refused while an invitation or reset of that username is pending, naming
  it; `resend` sends one more email to the same id, and `status` lists invitations beside resets;
- a record without a kind is read as a reset;
- the commands, each in a new process: an interrupted `invite` prints its id and the `resume` it
  needs, and `resume` finishes it from the journal.

`tests/admin.test.ts` runs the admin client against a scripted stand-in. It proves:

- the bootstrap `503` on the token request is waited out, bounded by its own setting;
- a token request, a read and a change that get no answer each fail within the deadline plus one
  second, a change as uncertain and a read as failed, and so does an answer whose body never ends;
- a read is retried after a `503`, a `429` and a dropped connection, never more often than its bound;
  a `Retry-After` is waited out, one over the cap is not, and the waits are jittered;
- a `POST`, `PUT` or `DELETE` whose connection drops, or that answers `503`, is sent exactly once.

`tests/reset-coordinator.test.ts` runs the owner reset without Keycloak, against a stand-in
(`tests/support/stand-in.ts`) that can fail any request before it takes effect, carry it out and drop
the connection, carry it out and never answer, or answer 404 while leaving the thing in place. In both realms it proves:

- a crash after every journal write, and a failed journal write after every step, are finished by
  `resume` in a fresh process: no old credential, grant or session is left, the account is enabled
  only after the revocation was read back, and at most one link is sent per command;
- a lost answer on the disable, the logout, a grant or credential removal, the re-enable and the email
  is finished the same way; a lost email answer is reported as unknown and `resume` does not send again;
- a disable, logout, credential removal or email that Keycloak takes and never answers ends the
  command within the deadline, was sent once, and is noted as unknown; `resume` finishes it without
  sending the disable, the removal or the email again;
- `resend` sends one more email and removes nothing; after re-enrolment it completes instead, and it
  stops on a partial enrolment, a changed address, or an account suspended after the reset;
- an account re-enabled during the revocation is disabled again and noted; a 404 that left a credential
  in place is not taken as removed; a logout answered as done that left sessions keeps the operation at
  revoke, disabled and unmailed, until a read-back finds nothing left;
- an account deleted and replaced under the same username stops the operation, and the new account is
  untouched;
- a new `reset` is refused while one is unfinished, or waiting on a link not yet used, and on a
  disabled account or an unreadable journal;
- the journal holds no username, address or token, and is mode 0600 outside Windows; a live lock
  refuses a second command, and a stale one on this host is broken;
- an operation is refused on another Keycloak instance or realm before any request, and `status`
  changes nothing;
- the commands, each in a new process: a state directory is required, an interrupted `reset` prints
  its id and `resume ID`, and `resume` and `resend` finish it from the journal.

`tests/account.test.ts` proves the account actions:

- the realm enables only the three actions above, and `check` fails when `UPDATE_PASSWORD` is
  enabled;
- with configure applied, `kc_action=UPDATE_PASSWORD`, `CONFIGURE_TOTP` and `UPDATE_PROFILE` reach
  no page and add no credential;
- a second authorization in the same browser asks for the username again;
- a member adds a second passkey, and it signs in;
- answering the delete page with Decline keeps the passkey;
- a removed passkey is refused, and the remaining one still signs in;
- a member cannot delete another member's credential by naming its id;
- regenerated recovery codes replace the old set;
- a member who deletes their passkey while recovery codes remain still signs in with a code;
- a member who deletes their only credential cannot sign in, and after the owner's `reset` and
  re-enrolment signs in as the same subject with the same audience and scope (#432);
- logout and revocation end the session, and a reused refresh token is refused and ends the
  session.

`tests/events.test.ts` proves the security events:

- the realm stores user and admin events for the defined types, with representations, at the
  defined expiries;
- `check` fails when a defined type stops being stored, and when the admin-event expiry drifts;
- `identity-recorder` reads events, admin events, the event settings and the realm, and is refused
  users, credentials, clients and a change to the event settings;
- a passkey sign-in records `LOGIN` and `CODE_TO_TOKEN`, a credential deletion records
  `REMOVE_CREDENTIAL`, and enrolment records one `UPDATE_CREDENTIAL` per credential;
- the admin event for a created member carries its representation, and that representation holds no
  credential.

`tests/backup.test.ts` proves `backup`:

- a path in the repository is refused, an existing dump or sidecar is never overwritten, and a
  failed, empty or missing dump command leaves no file behind (these run without Keycloak);
- a dump of the compose database starts with `PGDMP` and matches its sidecar's hash and size;
- the dump restores, through `pg_restore`, into a scratch database that holds the member, the
  member's credentials and the realm's signing keys. The scratch database is dropped afterwards;
- `--docker-host` reaches the stack through the named engine: with the local engine's own endpoint
  the dump matches its sidecar, and with an engine nothing listens on, the container lookup, the
  dump and the clock reading each fail and no file is left, even while a local stack is running;
- the sidecar's start is the earlier and its finish the later of the two clocks, whichever is ahead,
  and a clock that cannot be read before or after the dump leaves no file;
- `--docker-host` without a value, or with a command after `--`, is refused.

The SSH transport itself is not exercised by the tests; it is Docker's own `-H ssh://`.

`tests/restore-boundary.test.ts` starts identity-restore's recorder and dump check in a child
process (`tests/support/restore-boundary.ts`), importing them from `workloads/identity-restore` at
run time; no code from that workload is copied here, and this workload's package does not depend
on it. It runs with the other suites, in CI too. It proves that, on this realm, a recorder window after its bootstrap is covered with its canary found
and holds the member's sign-in, and that `verifiedMeta` accepts a dump from `backup`. With
`REMOVE_CREDENTIAL` removed from the stored types, the same window is a gap. That was checked by
hand and is not a test.

`workloads/game-service/tests/keycloak-through-edge.test.ts` takes it further. A member's real
game-cli token crosses the edge into game-service, and the same member's adventures token is
refused at the edge. It gets its tokens from `tests/support/mint.ts`, a test-only command:

```powershell
node tests/support/mint.ts mint t2-example
```

```powershell
node tests/support/mint.ts remove t2-example
```

The tests use a software WebAuthn authenticator (`tests/support/authenticator.ts`). It proves the
server side of the ceremony. It says nothing about real browsers or real authenticators.

`tests/support/smoke-member.ts` keeps one such authenticator between runs, for game-api's live check
([`deploy/game-api`, "After the first apply"](../../deploy/game-api/README.md#after-the-first-apply)).
It needs no admin access and no mail catcher: it uses only the realm's public sign-in pages.

```powershell
node tests/support/smoke-member.ts enrol --link LINK --username USERNAME --store FILE
```

```powershell
node tests/support/smoke-member.ts token --store FILE
```

`enrol` follows an `invite` link, registers the passkey and signs in once through game-cli. `token`
signs in through game-cli and prints the issuer, the subject and a member access token as JSON. `FILE`
holds the passkey's private key, so whoever reads it can sign in as that member. It is refused inside
this repository, never overwritten by `enrol`, and rewritten after every sign-in so the signature count
keeps rising. The recovery codes Keycloak shows during enrolment are not kept: a smoke member that
loses its store needs an owner reset.

The suites enrol their synthetic members the way the owner does: `invite`, then the link, which they
read from the mail catcher's API (`IDP_MAIL_API`, default `http://localhost:8025`). `takeLink` reads
the oldest unread message to the address and deletes only that one, so two links are read in the
order they were sent. No member ever
holds a password. A member with only one credential, which `invite` never makes, gets the same kind of
link asking for that one action.

`tests/operators.test.ts` proves the operators realm:

- `check` passes, and names a brokered GitHub provider and a drifted access-token lifetime, which
  `configure` puts back;
- an invited operator signs in to `dashboard` with a passkey. The ES256 token's `kid` is in the
  operators key set and not the members one, its `iss` is the operators issuer, its `sub` is the
  account's id, and it carries no game audience. The ID token carries no address;
- an invited operator signs in to `licensing`, to `workflows` and to `chat`, with a passkey: the token's `iss` is the operators issuer,
  its `sub` is the account's id, its `azp` is that client, there is no address and no `dashboard:read`;
  the client is refused without its secret, with `offline_access` or `dashboard:read` (`invalid_scope`)
  and from another redirect address;
- a recovery code signs the operator in once; a foreign passkey and a wrong client secret are refused;
- `dashboard` cannot ask for an offline session (`invalid_scope`);
- nothing crosses between the realms: neither holds the other's accounts or clients, a member cannot
  sign in to `dashboard`, and an operator's passkey does not sign in to `game-cli`.
- the owner signs in through `game-owner` with the operator's passkey: the ES256 token's `iss` is the
  operators issuer, its `azp` is `game-owner`, its `sub` is the account's id and its `aud` contains
  the game audience, which equals the members one; `offline_access` gets `invalid_scope`, and a
  member's passkey does not sign in to it.
- the owner reset of an operator (#433): with a Dashboard session live, `reset` leaves no credential,
  session or grant before re-enrolment, and the Dashboard refresh tokens, the old passkey and an old
  recovery code are refused. A member signed in to `game-cli` keeps their credentials, session and
  refresh. Re-enrolled by the reset's link, the operator signs in to `dashboard` on the same issuer
  and subject, and the wrong secret and `offline_access` are still refused. Skipping the reset's
  logout or credential removal fails it.
- the assistant clients: for `claude`, `chatgpt` and `codex`, the owner's passkey and consent with
  `openid dashboard:read` give an ES256 access token whose `kid` is in the operators key set, whose
  `iss` is the operators issuer, `aud` contains the MCP audience, `scope` contains `dashboard:read`,
  `sub` is the owner and `exp` is in the future; the ID token lacks the MCP audience, the refresh
  token is a session (not offline) token, and the consent is a stored grant. Without the scope the
  token has no MCP audience; a declined consent issues no code; `codex`'s port-less loopback
  registration accepts its callback on two different ports and refuses another path;
- `dashboard` cannot get the MCP audience: asking for `dashboard:read` is `invalid_scope`, and its
  own token lacks the audience;
- no assistant can ask for `offline_access` (`invalid_scope`), and a `plain` PKCE challenge is
  refused;
- discovery (`openid-configuration` and `oauth-authorization-server`) answers without credentials,
  lists `dashboard:read` and S256, does not list `offline_access`, and advertises the `iss` response
  parameter;
- a refresh after the session is revoked fails, though the token was rotated and worked before;
- the owner reset removes an assistant's consent, and its refresh token is refused;
- `check` names an MCP audience mapper on `dashboard` and a password grant enabled on `claude`, and
  `configure` puts both back;
- `n8n`: client credentials with `dashboard:read` give a 5-minute ES256 token on the operators issuer
  whose `aud` is the MCP audience alone, whose `sub` is the service account's id, and no refresh token;
  without the scope the token names no audience. A wrong secret, `offline_access` (`invalid_scope`), and
  the browser, implicit, password, device and CIBA flows are refused;
- `check` names a service account enabled on `licensing`, `dashboard:read` held by `licensing`, and a
  realm role, a client role or a scope mapping on `n8n`, and `configure` puts each back. Created from
  nothing, `n8n` is the same after a second `configure`, its secret and `sub` included.

Without `KC_BOOTSTRAP_ADMIN_PASSWORD` the suite skips locally. Under CI (`CI` set) it fails instead.

## Open, and not settled here

- **Decided on 2026-11-27, live since 2026-11-28** (`design/g3/90-decisions.md`): the deployment at
  `id.subzerodev.com` is [`deploy/identity-provider`](../../deploy/identity-provider/README.md), first
  applied on 2026-11-28, with both realms written by `configure`. The realms here carry the other
  rulings: enrolment by invitation, the owner reset, the D9 lifetimes, the relying-party ID as a
  setting, and the `operators` realm. The Resend domain `id-mail.subzerodev.com` is verified.
  `game-api` (S14) has been its first consumer since 2026-12-01. The Dashboard signs in through
  `operators` (S37). Adventures has signed in through `members` since 2026-12-02
  (SubZeroDev.Adventures `deploy/README.md`, "Sign-in"); enrolment there is by invitation only, so a
  visitor without one plays as a guest. Watchdog has no sign-in of its own turned on (checked
  2026-12-02: its auth status reports `authEnabled: false`); Cloudflare Access fronts it.
- **D3:** the brute-force numbers are test values.
- **R1** is split (`design/g3/90-decisions.md`, 2026-11-30). Before `game-api` (S14) goes live: a
  scheduled backup that leaves the VPS, and the owner-only restore above. Before anyone other than
  the owner enrols: the removals record, its replay and their rehearsal. The scheduled backup is
  live (daily, kept 30 days; `deploy/identity-provider/README.md`, "Backups"): it started on
  2026-12-01, when the owner decrypted its first copy. That met the first part.
- **D6** is decided (`design/g3/90-decisions.md`, 2026-11-30): a member a restore's replay leaves with
  no passkey and no recovery codes is recovered with `reset`, which the restore report names.
- **Deleting the last credential** is allowed (decided 2026-12-03, #432). Recovery codes count as a
  usable credential, so deleting the passkey while codes remain is not a lockout. A member who
  deletes every credential asks the owner, who runs `reset`; the member keeps their subject.
- **The reset's policies** are decided (`design/g3/90-decisions.md`, 2026-12-03). An earlier link, a
  link from before a reset, and a registration already open keep working until the link's 24 hours
  run out (#427). The owner is the one writer, from one machine and one state directory (#430). A
  partial enrolment stops the operation for the owner to decide per account. Journalling `invite`
  was decided on 2026-12-03 (S16).
- **Event retention.** The 30-day expiries are test values. How long events and backups are kept is
  not decided.
- **Restoring the realm.** `restore` puts a dump back for the owner only; it replays nothing, and
  no production realm has been restored. Complete-loss recovery of the host is not shown.
- **Backup file modes on Windows.** Mode 0600 is not enforced there.
- An unknown username answers "Invalid username.", while a known username with no credential gets
  a generic error page. The two answers differ, so they reveal whether a username exists. This is
  Keycloak's behaviour and is recorded, not accepted.
