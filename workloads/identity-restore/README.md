# identity-restore

Restoring Keycloak's database rolls back everything members did after the backup: a passkey they removed
works again, a used recovery code works again, a deleted account comes back, a disabled account is
enabled, and every session and refresh token issued since is valid again. Under R1-a
([decision log, 2026-11-21](../../design/g3/90-decisions.md)) this workload keeps an off-host record of
Keycloak's security events and, after a restore, replays the removals onto the restored realm before
members are let back in.

It is not deployed anywhere. Nothing here authorises a production restore, a live configuration
change or an account migration. **G1 (the restore proof) is a production gate and is not waived by
R1-a**; its evidence is reported separately from these tests.

## What it does, and what it does not

| Rolled back by the restore | Repaired by | If the record has a gap over it |
|---|---|---|
| Sessions, refresh tokens, logouts | the session reset (realm `notBefore` = now, log everyone out) | still repaired: the reset does not depend on the record |
| A removed passkey or other credential | replaying the recorded `DELETE` / `REMOVE_CREDENTIAL` | **not repaired**; the gap blocks reopening |
| A used recovery code | replaying the recorded code sign-in: the whole code set is removed | **not repaired**; the gap blocks reopening |
| A deleted account | replaying the recorded deletion | **not repaired**; the gap blocks reopening |
| A disable, enable or temporary lockout | replaying the recorded change; a temporary lock becomes a disable plus a release marker | **not repaired**; the gap blocks reopening |
| Anything added after the backup (a new passkey, a new account, a role grant) | nothing: it is lost, and the plan lists it | lost |

The session reset covers session rollback only. It cannot repair an unrecorded credential removal, a
consumed recovery code or an account deletion. A window the recorder could not vouch for is a gap,
and a gap anywhere between the replay window's start and the old service's end blocks the restore.
What happens when a gap cannot be closed is an owner decision and is not settled here (see
*Open owner decisions*).

## Components

| Command | Credentials | What it does |
|---|---|---|
| `install-schema` | record database owner | creates the schema and grants the two roles: the recorder may only `INSERT` (column-level) and read its own windows; the restorer may read and write the restore log |
| `record [--once] [--interval-ms N]` | Keycloak recorder client (`view-events`, `view-realm`), record recorder role | one window per cycle: checks the realm's event settings, signs the canary in, reads events by time-range bisection, and writes the window as `covered` only if every check passed, else `gap` with the reasons |
| `backup --out FILE -- CMD…` | the database dump command's | runs the dump, writes `FILE` and `FILE.meta.json` (start, finish, sha256, bytes); refuses to write metadata if the dump failed |
| `coverage --dump FILE` | record restorer role | read-only: is the record complete for a restore of `FILE`? |
| `plan --dump FILE` | operator client, record restorer role | read-only: the replay intents and findings |
| `restore --dump FILE --restore-id ID [--reopen] [--reset-everyone]` | operator client (master realm admin), record restorer role | the procedure below |
| `release-temp-locks` | operator client, record restorer role | lifts the disables that stand in for temporary lockouts that have ended |

Shared options: `--margin-ms N` (default 60000), `--service-ended-at T`, `--store-retired-at T` (epoch
ms or ISO), `--member-clients a,b`, `--accept-resets-owed`.
Environment and exit codes are listed in the header of [`src/cli.ts`](src/cli.ts). Exit 0 is success,
2 means blocking findings (the realm stays held), 3 means the restore was refused, and 1 is an error.

## The restore procedure (`restore`)

1. Refuse if this restore ID already reopened the realm, or if the replay window reaches back over an
   earlier restore that reopened.
2. Hold: disable the realm.
3. Check coverage from `backup start − margin` to the old service's end.
4. Plan, then apply the removals. Each one reads before it writes, so a rerun is all no-ops. Before
   it disables a temporarily locked member, it writes that member's release target (the account's
   state before the restore touched it) to the restore log as a `locking` entry. A rerun after an
   interruption takes the target from that entry, not from the account it has already disabled.
5. Session reset: realm `notBefore` = now, and log every session out.
6. Check that every member client signs in through fixA.
7. List members left with no passkey and no recovery codes. Those the replay left that way owe an
   owner reset (D6), and the report names each in `resetsOwed` with the command that resets them.
   They hold the realm until `--accept-resets-owed` acknowledges them; they do not stop it reopening.
8. Re-run step 4 without writing: every removal must now be a no-op.
9. Reopen only with `--reopen` and only if nothing above blocks.

A rerun with the same `--restore-id` continues a held restore. A rerun after it reopened is refused.

## Runbook

**Before any backup is taken that a restore might use**

- Run `record` continuously, against a record store on a different host from Keycloak and its
  database. A record kept on the Keycloak host is lost with it, which is why the spike's local file
  was rejected.
- Keep the realm's event settings as the recorder requires them: user events on with the required
  types listed explicitly, admin events on with representations, and both expiries at least the
  recorder's minimum. If a setting fails its check, or the canary sign-in is not found, the window is
  written as a gap and the restore stays blocked.
- Take backups only through `backup`, so that the dump's start and finish times are recorded beside it.

The restore signs in as a confidential client in the `master` realm with a service account holding the
`admin` role (`KC_OPERATOR_CLIENT_ID`). It lives in Keycloak's database, so create it before the first
backup a restore might use: a client made later is not in the dump.

**Restore**

On a fresh host, "restore the database" in step 4 means: start the database alone, put the dump into it
(`identity-provider`'s `restore`), then start Keycloak. Keycloak can report healthy and still answer 503
"Bootstrap in progress" for a few seconds; run the command again.

1. Close public ingress to Keycloak. Leave it closed until the procedure reopens the realm. The
   realm hold stops sign-in and refresh, but it does not stop requests that reach Keycloak.
2. Drain the old service, then note when it ended. That time is `--service-ended-at`.
3. Let the recorder complete one cycle past the end, then take the old Keycloak database out of
   service and note the time. That time is `--store-retired-at`. Windows polled after it are ignored,
   because the recorder could be reading from the restored database. Stop the recorder before step 4.
4. Restore the database and start Keycloak on it.
5. Run `coverage` and `plan`, and read both.
6. Run `restore` without `--reopen`, passing every client members sign in through in
   `--member-clients`. The member clients must be complete: a client left off the list is not
   checked for fixA (see *Open owner decisions*).
7. When it reports `held` with nothing blocking, rerun it with the same `--restore-id` and `--reopen`.
   If the only blocking finding is resets owed, read the names, then add `--accept-resets-owed`.
8. Reopen ingress. Run `release-temp-locks` on a schedule until it reports nothing pending.
9. For each member in `resetsOwed`, run its command in `workloads/identity-provider`: the owner reset
   ([`identity-provider`, "Enrolment and reset"](../identity-provider/README.md#enrolment-and-reset)). It is journalled, so
   `status`, `resume` and `resend` continue it. The member keeps their account and subject, and
   enrols a passkey again from the new link. Until then they cannot sign in.

**Do not**

- Change the realm's configuration, flows, clients or roles between the backup and the restore.
  An admin change of that kind is a blocking `configuration-changed` or `access-removed` finding,
  because the replay cannot reproduce it.
- Re-apply fixA to a restored realm by hand to clear a fixA finding. A backup taken before fixA was
  applied needs a decision (see below).
- Pass `--accept-resets-owed` without reading the names it accepts. Each one is a reset you owe.

## When the old host is simply gone

Steps 2 and 3 above need the old Keycloak alive. If the host is lost, whatever happened after the
recorder's last window was never read, so `coverage` reports a `tail` gap and `restore` holds the realm.
With the rehearsal's settings that stretch is a few seconds; with the defaults (a 60 s interval and a
10 s settle) it is about 70 s. Decided (2026-12-24): every member is reset and the realm then reopens.

1. Run `restore` as above and read the gaps. Nothing is reset yet.
2. Rerun it with the same `--restore-id`, adding `--reset-everyone` (and `--reopen` when nothing else
   blocks). Every credential of every member is removed on that run, so this cannot be taken back short of
   restoring the dump again. The gap no longer blocks. A missing or inconsistent `--store-retired-at`
   still does, and then nothing is removed.
3. Send each member in `resetsOwed` a link, as in step 9 above. Where `reset` refuses because an earlier
   invitation or reset "sent a link that has not been used", run the `resend` it names instead. Members in
   `resetsOnceEnabled` are disabled, which `reset` refuses; do theirs after enabling them.
4. Recheck by hand any account disabled or deleted during the unrecorded time: a reset of credentials
   does not restore either, and nothing lists them.

## The fresh-host rehearsal

[`rehearsal/run.ts`](rehearsal/run.ts) runs the whole procedure against a real Keycloak with disposable
accounts, and exits 0 only if every check passed. Its header says what it needs and what it does not show.

```powershell
node rehearsal/run.ts
```

It passed on 2026-12-24 against the Keycloak image `identity-provider` pins (26.8.1):

- **Drained.** After the backup: a member and an admin each removed a passkey, recovery codes were used,
  one account was deleted, one disabled, one locked out, one reset by the owner, and an offline session
  was revoked. The identity host was destroyed with its volumes. The dump alone brought the passkeys, the
  deleted and disabled accounts and the session back. After `restore` all of those removals were in place
  again, the report named every account it touched, an untouched member kept their subject, and the D6
  reset kept the subject of a member left with nothing.
- **Lost.** The host was destroyed with one removal not yet read. `restore` exited 2 with a `tail` gap and
  the realm stayed disabled. With `--reset-everyone` it reopened, the unread removal could not sign in,
  and an owner reset brought the member back with the same subject.

The first run could not reopen the realm: `execute-actions-email` and an admin's grant revocation were
`unexpected-user-action`. Every `invite` and `reset` sends the first and every `reset` does the second.

CI does not run it. Run it after changing this workload or the Keycloak image.

## What G1 established about Keycloak 26.8.1

The fakes in `tests/fakes.ts` answer the way the real server did in G1. Where the workload depends on
Keycloak's behaviour, it was observed there, not assumed:

- The events API's `dateFrom` and `dateTo` are both inclusive, in milliseconds.
- An admin event names the acting client by its internal id (a UUID) in `authDetails.clientId`, not by
  its `clientId`. The restore resolves its own id (`Keycloak.identities`) so that it can recognise its
  own changes.
- An admin `UPDATE` of a user writes `previous_enabled` / `updated_enabled` only when `enabled` changed.
  An admin disabling an account that is already disabled leaves only `"enabled": false` in the
  representation. `release-temp-locks` reads both, and keeps an account disabled when it cannot tell.
- A temporary lockout's `not_before` is a UTC time with no zone. Brute-force state is not in the
  database, so a restore cannot bring a lock back; the replay holds the account disabled until the
  lock's end instead.
- A sign-in with a recovery code is a `LOGIN` with `credential_type=recovery-authn-codes`.
- While the realm is held, the recorder's canary sign-in is refused (`Realm not enabled`), so the
  recorder writes nothing during the hold.
- Admin-event retention is not in `/events/config`; that endpoint rejects an `adminEventsExpiration`
  field with 400. It is the realm attribute `adminEventsExpiration`, a string of seconds, which a
  client with `view-realm` reads from `GET /admin/realms/{realm}`. An empty, `0` or absent value means
  no expiry. This was checked after G1, on 2026-11-21, in a disposable 26.8.1. The recorder checks a
  window against both the user-event and the admin-event expiry. If the attribute is not a whole
  number of seconds, the window is a gap.
- Keycloak deletes expired admin events by age, at its `ClearExpiredAdminEvents` sweep. The expiry is
  not stamped on an event when it is written, so a new or shorter expiry also deletes older events.
  This was observed on 2026-11-21 in a disposable 26.8.1, with the sweep run every 15 s instead of
  the default 900 s. Admin events written before `adminEventsExpiration` was set to 60, and admin
  events written after, were both deleted by the first sweep after they were 60 s old (about 70 s
  after they were written). That matches the recorder's horizon, which is the poll time minus the
  expiry.

## Residual exposures

These remain with R1-a as built. None of them has been accepted; each needs an owner decision before
production, except the one marked decided.

- Anything a member added after the backup is lost: a new passkey, a new account, an enrolment. A
  member who enrolled after the backup is gone entirely. Inviting them again makes a new account with
  a new subject, so whatever a consumer stored under the old subject no longer belongs to anyone.
- One used recovery code removes the member's whole code set, not just that code. A code-set
  *creation* event inside the margin is also read as a use and drops the set (observed in G1 for the
  margin member `pia`).
- A member whose only credential was removed after the backup is left with nothing (`carol` in G1).
  *Decided (D6, 2026-11-30):* the restore names them and the owner resets each after it reopens.
  They cannot sign in until their reset is done.
- An enrolment link sent after the backup and not yet used still enrols after the restore, until its
  24 hours run out. Neither the session reset nor the replay ends it (observed in the rehearsal; the same
  behaviour as #427). Whoever reads that mailbox can register a passkey on the account.
- A backup taken within the margin (60 s) of the recorder's first window cannot be restored: the record
  does not reach back far enough.
- A compromised recorder can insert false `covered` windows or false events. The schema stops it from
  updating or deleting rows, not from inserting them.
- The record trusts the clocks of the Keycloak host, the recorder and the record store. Skew wider
  than the settle delay can leave an event outside every window.
- Any event in a gap is not replayed. The procedure detects the gap and blocks; it does not recover
  the event.
- The record store is to be a shared PostgreSQL on the VPS with a copy leaving the VPS every minute
  (decided 2026-12-24, amending R1-a's off-host rule). Losing the VPS then loses about the last 3 minutes
  of the record. It is not built, and who can reach it is not decided. This workload provisions one for tests only (`docker-compose.yml`).

## Open owner decisions

- The margin before the backup start (default 60 s).
- What to do with backups taken before fixA was applied.
- D2, D3 and D9. The identity provider's backup frequency, which sets the recovery point, is daily
  (decided 2026-11-30).
- The full list of member clients, including Adventures'.
- Whether configuration changes inside the margin are forbidden by policy or handled another way.

## Tests

```powershell
npm ci
```

```powershell
npm run typecheck
```

```powershell
npm test
```

The store's grant tests need a PostgreSQL server. Start the one in `docker-compose.yml` and set
`RECORD_TEST_DATABASE_URL=postgres://identity_record:identity_record@127.0.0.1:5433/identity_record`.
Without it they skip locally. Under CI they fail instead. The `identity-restore` job in
`.github/workflows/build.yml` runs them. G1 is not run in CI; it needs a disposable Keycloak.
