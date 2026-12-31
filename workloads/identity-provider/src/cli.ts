/**
 * Operator commands for the realms (`members`, `operators`, `academy`).
 *
 *   node src/cli.ts configure [--realm NAME | --all-realms]
 *                               make Keycloak match realm/NAME.json, then check it. On a test
 *                               target (KC_BASE_URL unset, or a loopback host on port 8180) naming
 *                               neither means every realm. Any other target is production: one of
 *                               the two is required, every value the realms use must come from
 *                               IDP_<NAME>, and all of them are checked before anything changes
 *   node src/cli.ts check [--realm NAME]
 *                               report every difference that matters for sign-in safety (exit 1 on
 *                               any); every realm when --realm is not given. In production the
 *                               values come from IDP_<NAME> as for configure (the mail password,
 *                               never compared, excepted)
 *   node src/cli.ts jwks [--realm NAME]
 *                               print a realm's published key set, for pinning at the edge
 *   node src/cli.ts invite USERNAME --email ADDRESS [--realm NAME] --state DIR
 *                               a journalled operation: create an account and email it a link that
 *                               registers a passkey and recovery codes. Prints the operation id; the
 *                               record is written before the create, and an account it made is never
 *                               deleted. When it is interrupted, the exit is 1 and `resume ID`
 *                               continues it
 *   node src/cli.ts reset USERNAME [--realm NAME] --state DIR
 *                               a journalled operation: disable the account, remove every credential,
 *                               client grant and session, enable it again and email a new link; the
 *                               account and its subject are kept. Prints the operation id; when it is
 *                               interrupted, the exit is 1 and `resume ID` continues it
 *   node src/cli.ts status [ID] --state DIR
 *                               an operation's record and what the account looks like now (changes
 *                               nothing); every operation in the journal when no ID is given
 *   node src/cli.ts resume ID [--realm NAME] [--username USERNAME --email ADDRESS | --account UUID] --state DIR
 *                               continue an unfinished operation from its record; never sends a
 *                               second email. An invitation interrupted before Keycloak named its
 *                               account needs its username and address again (checked against the
 *                               record), or the account the owner confirmed is its own
 *   node src/cli.ts resend ID [--realm NAME] --state DIR
 *                               for an operation waiting on enrolment: look at the account and, if
 *                               nothing has been enrolled, ask for one more email; removes nothing
 *
 * end-sessions without --realm skips, and says so, a realm that does not exist yet.
 *
 * jwks, invite and reset act on the members realm unless --realm names another; resume and resend
 * act on the realm the operation's record names, and refuse when --realm names another. invite,
 * reset, status, resume and resend exit 0 when nothing waits on the owner (the email was accepted, or the
 * member enrolled) and 1 when something does. Their state directory (`--state DIR`, or
 * IDP_STATE_DIR) holds the operation journal and must be outside the repository.
 *   node src/cli.ts end-sessions [--realm NAME]
 *                               end every session and refresh token in a realm (offline ones
 *                               included) by setting its notBefore to now and logging everyone out;
 *                               the step after a dump is restored. Every realm when --realm is not
 *                               given
 *   node src/cli.ts backup --out FILE [--docker-host URL | -- COMMAND...]
 *                               dump the member database to FILE, outside the repository, with
 *                               FILE.meta.json beside it; prints only the path, size and sha256.
 *                               --docker-host (or IDP_DOCKER_HOST) reads the stack on another
 *                               machine's Docker, such as ssh://user@vps for the deployed stack
 *
 *   node src/cli.ts restore --from FILE [--docker-host URL]
 *                               put a dump that backup wrote back into the compose database: checks
 *                               it against FILE.meta.json, refuses while the stack's Keycloak runs,
 *                               and streams it to pg_restore in one transaction. The owner-only
 *                               restore; the README's "Restoring the realm" has the steps around it
 *
 * Environment: KC_BASE_URL (default http://localhost:8180), KC_BOOTSTRAP_ADMIN_USERNAME (default
 * bootstrap-admin), KC_BOOTSTRAP_ADMIN_PASSWORD (required), and IDP_<NAME> to override a value in
 * the realm files. `backup` and `restore` need no admin credentials: they run pg_dump and pg_restore
 * in the running `db` container of compose project IDP_COMPOSE_PROJECT (default identity-provider).
 */
import { pathToFileURL } from "node:url";

import { KeycloakAdmin } from "./admin.ts";
import { backup, composeClock, composeDb, composeDumpCommand, dockerTarget, metaPath } from "./backup.ts";
import { Journal } from "./journal.ts";
import { describe, exitCode, invite, reset, resend, resume, status } from "./reset.ts";
import type { Continue } from "./reset.ts";
import { composeRestoreCommand, restore, running } from "./restore.ts";
import { endSessions } from "./sessions.ts";
import { REALMS, check, configure, isRealmName, loadDefinition, publishedKeys, requireMailPassword } from "./realm.ts";
import type { RealmDefinition, RealmName } from "./realm.ts";

export function adminFromEnv(env: NodeJS.ProcessEnv = process.env): KeycloakAdmin {
  const password = env["KC_BOOTSTRAP_ADMIN_PASSWORD"];
  if (!password) throw new Error("KC_BOOTSTRAP_ADMIN_PASSWORD is not set");
  return new KeycloakAdmin({
    baseUrl: env["KC_BASE_URL"] ?? "http://localhost:8180",
    username: env["KC_BOOTSTRAP_ADMIN_USERNAME"] ?? "bootstrap-admin",
    password,
  });
}

/** Only the compose stack's own address is a test target; a tunnel or any other host is production. */
export function isTestTarget(env: NodeJS.ProcessEnv = process.env): boolean {
  const base = env["KC_BASE_URL"];
  if (base === undefined) return true;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return false;
  }
  return url.port === "8180" && (url.hostname === "localhost" || url.hostname === "[::1]" || /^127(\.\d+){3}$/.test(url.hostname));
}

/**
 * The definitions `configure` will apply, every one loaded and validated before any request: in
 * production the realms must be named (`--realm NAME` or `--all-realms`) and no test default is used.
 */
export function configureDefinitions(args: readonly string[], env: NodeJS.ProcessEnv = process.env): RealmDefinition[] {
  const all = args.includes("--all-realms");
  const { realms, named, rest } = realmOption(args.filter((a) => a !== "--all-realms"));
  if (rest.length) throw new Error(`configure takes --realm NAME or --all-realms, not ${rest.join(" ")}`);
  if (all && named) throw new Error("give --realm NAME or --all-realms, not both");
  const production = !isTestTarget(env);
  if (production && !all && !named) throw new Error(`${env["KC_BASE_URL"]} is a production Keycloak: name the realm with --realm NAME, or give --all-realms. Nothing was changed`);
  const definitions = realms.map((name) => loadDefinition(env, name, { production }));
  definitions.forEach(requireMailPassword);
  return definitions;
}

/** The definitions `check` compares against: in production, never one filled from a test default. */
export function checkDefinitions(args: readonly string[], env: NodeJS.ProcessEnv = process.env): RealmDefinition[] {
  const production = !isTestTarget(env);
  return realmOption(args).realms.map((name) => loadDefinition(env, name, { production, comparing: true }));
}

async function runBackup(args: readonly string[]): Promise<number> {
  const sep = args.indexOf("--");
  const own = sep >= 0 ? args.slice(0, sep) : args;
  const value = (flag: string) => { const at = own.indexOf(flag); return at >= 0 ? own[at + 1] : undefined; };
  const out = value("--out");
  const host = own.includes("--docker-host") ? value("--docker-host") : dockerTarget().host;
  if (!out || out.startsWith("--") || (own.includes("--docker-host") && (!host || host.startsWith("--")))) {
    console.error("usage: node src/cli.ts backup --out FILE [--docker-host URL | -- COMMAND...]");
    return 2;
  }
  if (sep >= 0 && host) {
    console.error("backup: a dump command after -- runs as given, so --docker-host and IDP_DOCKER_HOST cannot apply to it");
    return 2;
  }
  let meta;
  if (sep >= 0) meta = await backup(out, args.slice(sep + 1));
  else {
    const target = { host };
    const project = process.env["IDP_COMPOSE_PROJECT"] ?? "identity-provider";
    const container = composeDb(project, target);
    console.log(`from the db container ${container.slice(0, 12)} of compose project ${project} on ${host ?? "the local Docker"}`);
    meta = await backup(out, composeDumpCommand(container, target), Date.now, composeClock(container, target));
  }
  console.log(`backup ${out} (${meta.bytes} bytes, sha256 ${meta.sha256})`);
  console.log(`metadata ${metaPath(out)}`);
  return 0;
}

async function runRestore(args: readonly string[]): Promise<number> {
  const value = (flag: string) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : undefined; };
  const from = value("--from");
  const host = args.includes("--docker-host") ? value("--docker-host") : dockerTarget().host;
  if (!from || from.startsWith("--") || (args.includes("--docker-host") && (!host || host.startsWith("--")))) {
    console.error("usage: node src/cli.ts restore --from FILE [--docker-host URL]");
    return 2;
  }
  const target = { host };
  const project = process.env["IDP_COMPOSE_PROJECT"] ?? "identity-provider";
  const container = composeDb(project, target);
  console.log(`into the db container ${container.slice(0, 12)} of compose project ${project} on ${host ?? "the local Docker"}`);
  const meta = await restore(from, composeRestoreCommand(container, target), () => running(project, "keycloak", target).length > 0);
  console.log(`restored ${from} (${meta.bytes} bytes, sha256 ${meta.sha256}), taken ${new Date(meta.startedAtMs).toISOString()}`);
  console.log("start Keycloak, then run end-sessions and check");
  return 0;
}

/** Takes `--realm NAME` out of the arguments: the realms it names (every realm when absent) and the rest. */
function realmOption(args: readonly string[]): { realms: RealmName[]; named: boolean; rest: string[] } {
  const at = args.indexOf("--realm");
  if (at < 0) return { realms: [...REALMS], named: false, rest: [...args] };
  const name = args[at + 1];
  if (!name || !isRealmName(name)) throw new Error(`--realm takes one of ${REALMS.join(", ")}`);
  return { realms: [name], named: true, rest: [...args.slice(0, at), ...args.slice(at + 2)] };
}

const JOURNALLED = new Set(["invite", "reset", "status", "resume", "resend"]);

/** Takes `FLAG VALUE` out of the arguments. */
function option(args: readonly string[], flag: string): { value: string | undefined; given: boolean; rest: string[] } {
  const at = args.indexOf(flag);
  if (at < 0) return { value: undefined, given: false, rest: [...args] };
  const value = args[at + 1];
  return { value: value && !value.startsWith("--") ? value : undefined, given: true, rest: [...args.slice(0, at), ...args.slice(at + 2)] };
}

/** Takes `--state DIR` out of the arguments; IDP_STATE_DIR when absent. */
function stateOption(args: readonly string[]): { state: string | undefined; rest: string[] } {
  const at = args.indexOf("--state");
  if (at < 0) return { state: process.env["IDP_STATE_DIR"] || undefined, rest: [...args] };
  return { state: args[at + 1], rest: [...args.slice(0, at), ...args.slice(at + 2)] };
}

const print = (lines: readonly string[]): void => {
  for (const l of lines) console.log(l);
};

async function main(command: string | undefined, argv: readonly string[]): Promise<number> {
  if (command === "backup") return runBackup(argv);
  if (command === "restore") return runRestore(argv);
  if (command === "configure") {
    const definitions = configureDefinitions(argv);
    const admin = adminFromEnv();
    for (const def of definitions) {
      for (const line of await configure(admin, def)) console.log(line);
      console.log(`realm ${def.realm.realm} passes its check`);
    }
    return 0;
  }
  if (command === "check") {
    const definitions = checkDefinitions(argv);
    const admin = adminFromEnv();
    let failed = false;
    for (const def of definitions) {
      const problems = await check(admin, def);
      for (const p of problems) console.log(`problem: ${def.realm.realm}: ${p}`);
      if (problems.length === 0) console.log(`realm ${def.realm.realm} passes its check`);
      failed ||= problems.length > 0;
    }
    return failed ? 1 : 0;
  }
  const { state, rest: unstated } = stateOption(argv);
  if (command && JOURNALLED.has(command) && !state) {
    console.error(`${command} keeps its record in a state directory outside the repository: give --state DIR, or set IDP_STATE_DIR`);
    return 2;
  }
  const { realms, named, rest: args } = realmOption(unstated);
  // Commands about one account or one key set default to the members realm.
  const one = loadDefinition(process.env, named ? realms[0] : "members");
  const kc = adminFromEnv();
  switch (command) {
    case "end-sessions":
      for (const name of realms) {
        const realm = loadDefinition(process.env, name).realm.realm;
        if (!named && (await kc.raw("GET", `/realms/${realm}`)).status === 404) {
          console.log(`realm ${realm} does not exist; skipped`);
          continue;
        }
        const ended = await endSessions(kc, realm);
        console.log(`realm ${realm}: every token issued before ${new Date(ended.notBefore * 1000).toISOString()} is refused; ${ended.remaining.active} online and ${ended.remaining.offline} offline sessions remain`);
      }
      return 0;
    case "jwks":
      console.log(JSON.stringify({ keys: await publishedKeys(kc.baseUrl, one.realm.realm) }));
      return 0;
    case "invite":
    case "reset": {
      const mail = option(args, "--email");
      const [username] = mail.rest;
      if (!username || username.startsWith("--") || (command === "invite") !== mail.given || (mail.given && !mail.value)) {
        console.error(`usage: node src/cli.ts ${command === "invite" ? "invite USERNAME --email ADDRESS" : "reset USERNAME"} [--realm NAME] --state DIR`);
        return 2;
      }
      const journal = new Journal(state!);
      let id: string | undefined;
      const hooks = { started: (r: { id: string; realm: string }) => void ((id = r.id), console.log(`operation ${r.id}: ${command === "invite" ? "inviting" : "resetting"} ${username} in ${r.realm}`)) };
      try {
        const done = command === "invite" ? await invite(kc, journal, one, username, mail.value!, hooks) : await reset(kc, journal, one, username, hooks);
        print(describe(done));
        return exitCode(done);
      } catch (e) {
        if (id === undefined) throw e;
        console.error(`operation ${id} was interrupted: ${e instanceof Error ? e.message : String(e)}`);
        print(describe(journal.read(id)));
        return 1;
      }
    }
    case "status": {
      const journal = new Journal(state!);
      const [id] = args;
      if (!id) {
        const all = journal.list();
        if (!all.length) console.log(`no operations in ${journal.dir}`);
        for (const r of all) console.log(`${r.id} ${r.kind} ${r.phase} ${r.realm} ${r.user || "(account not yet known)"} started ${r.started}`);
        return 0;
      }
      const seen = await status(kc, journal, id);
      print(describe(seen.record, seen.observed));
      if (!seen.observed) console.log(`the account was not looked at: the operation belongs to ${seen.record.instance}, not ${kc.baseUrl}`);
      return exitCode(seen.record);
    }
    case "resume":
    case "resend": {
      const user = option(args, "--username");
      const mail = option(user.rest, "--email");
      const account = option(mail.rest, "--account");
      const [id] = account.rest;
      const usage = `usage: node src/cli.ts ${command} ID [--realm NAME]${command === "resume" ? " [--username USERNAME --email ADDRESS | --account UUID]" : ""} --state DIR`;
      if (!id || id.startsWith("--") || [user, mail, account].some((o) => o.given && (!o.value || command === "resend"))) {
        console.error(usage);
        return 2;
      }
      const journal = new Journal(state!);
      const opts: Continue = { ...(named ? { realm: one.realm.realm } : {}), username: user.value, email: mail.value, account: account.value };
      try {
        const done = await (command === "resume" ? resume : resend)(kc, journal, id, opts);
        print(describe(done));
        return exitCode(done);
      } catch (e) {
        const r = journal.find(id);
        console.error(`${command} ${id}: ${e instanceof Error ? e.message : String(e)}`);
        if (r) print(describe(r));
        return 1;
      }
    }
    default:
      console.error("usage: node src/cli.ts configure [--realm NAME | --all-realms] | check | end-sessions | jwks | invite USERNAME --email ADDRESS | reset USERNAME | status [ID] | resume ID [--username USERNAME --email ADDRESS | --account UUID] | resend ID | backup --out FILE [--docker-host URL] | restore --from FILE [--docker-host URL]  (add --realm NAME for one realm; --state DIR for invite, reset, status, resume and resend)");
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2], process.argv.slice(3)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
