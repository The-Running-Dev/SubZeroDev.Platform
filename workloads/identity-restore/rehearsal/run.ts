/**
 * The fresh-host restore rehearsal (issue 429, R1's second part): a real Keycloak and its database as the
 * identity host, the record store in a separate compose project as the record host, and disposable
 * accounts. It runs the recorder, `backup`, `restore` and the owner `reset` as their own processes, the
 * way an operator does, and destroys the identity host's containers and volumes before each restore.
 *
 *   node rehearsal/run.ts
 *
 * Two scenarios:
 *   drained  the old Keycloak stays up until the recorder has polled past the end of service: every
 *            removal made after the backup must stay removed, and the realm reopens.
 *   lost     the identity host disappears between two polls: the restore must hold the realm closed, until
 *            --reset-everyone removes every credential; then an owner reset brings a member back.
 *
 * It needs Docker, Node 24, `npm ci` here (identity-provider needs no runtime dependency), and ports
 * 5434, 5435, 8025, 8180 and 9180 free. It creates and removes its own compose projects
 * (`idp-rehearsal`, `record-rehearsal`) and touches nothing else. Exit 0 only if every check passed.
 * The two "hosts" share one Docker engine, so this shows that nothing the restore needs is stored with
 * the identity host; it does not show a second machine or a network between them.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const IDP = here("../../identity-provider/");
const IDP_PROJECT = "idp-rehearsal";
const RECORD_PROJECT = "record-rehearsal";
const RECORD_HOST = "127.0.0.1:5435/identity_record";
const OWNER_DB = `postgres://identity_record:identity_record@${RECORD_HOST}`;
const PREFIX = "rh";
const SETTLE_MS = 2000;
const INTERVAL_MS = 3000;
/** The restore's default margin before the backup, plus the settle delay and a poll. */
const PAST_MARGIN_MS = 70_000;

process.env["KC_BOOTSTRAP_ADMIN_PASSWORD"] ??= randomBytes(24).toString("hex");
process.env["IDP_COMPOSE_PROJECT"] = IDP_PROJECT;
const base = "http://localhost:8180";

// Imported at run time only, so this workload has no build dependency on identity-provider.
const support = (f: string) => import(new URL(`../../identity-provider/tests/support/${f}`, import.meta.url).href);
const members: any = await support("members.ts");
const { Authenticator }: any = await support("authenticator.ts");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = (m: string) => process.stdout.write(`${new Date().toISOString()} ${m}\n`);

const failures: string[] = [];
function expect(ok: boolean, what: string, detail?: unknown): void {
  log(`${ok ? "PASS" : "FAIL"} ${what}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(what);
}

// ---------------------------------------------------------------- hosts

const run = (cmd: string, args: string[], cwd = IDP, env: NodeJS.ProcessEnv = {}) => {
  try {
    return { code: 0, out: execFileSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }), err: "" };
  } catch (e: any) {
    return { code: (e.status ?? 1) as number, out: String(e.stdout ?? ""), err: String(e.stderr ?? e.message) };
  }
};
const must = (cmd: string, args: string[], cwd = IDP, env: NodeJS.ProcessEnv = {}) => {
  const r = run(cmd, args, cwd, env);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.code}: ${r.err || r.out}`);
  return r.out;
};
const identity = (...args: string[]) => must("docker", ["compose", "-p", IDP_PROJECT, "-f", "docker-compose.yml", ...args]);
const record = (...args: string[]) => must("docker", ["compose", "-p", RECORD_PROJECT, "-f", here("record-host.compose.yml"), ...args]);
const destroyIdentityHost = () => identity("down", "--volumes", "--remove-orphans");

/** A new identity host: an empty database, the dump put into it, then Keycloak on it. */
async function freshHost(dump: string): Promise<void> {
  identity("up", "-d", "--wait", "db", "mail");
  // The dump replaces what is there; on an empty database `--clean --if-exists` has nothing to drop.
  must("node", ["src/cli.ts", "restore", "--from", dump]);
  identity("up", "-d", "--wait");
  // Healthy can still mean "Bootstrap in progress" (503), or a dropped connection, for a few seconds.
  for (let i = 0; ; i++) {
    try { await members.environment().kc.get("/realms/members"); return; }
    catch (e) { if (i >= 30) throw e; await sleep(2000); }
  }
}

// ---------------------------------------------------------------- recorder, restore

let recorder: ChildProcess | undefined;
let recorderOutput = "";
function startRecorder(env: NodeJS.ProcessEnv): void {
  recorder = spawn(process.execPath, [here("../src/cli.ts"), "record", "--interval-ms", String(INTERVAL_MS), "--settle-ms", String(SETTLE_MS)],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  recorder.stdout!.on("data", (b) => { recorderOutput += b; });
  recorder.stderr!.on("data", (b) => { recorderOutput += b; });
}
async function stopRecorder(): Promise<void> {
  const child = recorder;
  recorder = undefined;
  if (!child || child.exitCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await gone;
}

const restoreCli = (env: NodeJS.ProcessEnv, args: string[]) => {
  const r = run("node", [here("../src/cli.ts"), ...args], here("../"), env);
  let json: any;
  try { json = JSON.parse(r.out); } catch { json = undefined; }
  if (json === undefined) log(`${args[0]} printed no report: ${r.err || r.out}`);
  return { code: r.code, report: json, stderr: r.err };
};

async function recordedThrough(t: number): Promise<void> {
  const c = new pg.Client({ connectionString: OWNER_DB });
  await c.connect();
  try {
    for (let i = 0; i < 60; i++) {
      const r = await c.query("select max(through_ms) as m from kc_record.kc_window");
      if (Number(r.rows[0]?.m ?? 0) >= t) return;
      await sleep(1000);
    }
    throw new Error(`the recorder did not get past ${new Date(t).toISOString()}: ${recorderOutput.slice(-2000)}`);
  } finally { await c.end(); }
}

// ---------------------------------------------------------------- setup

async function serviceAccount(e: any, realm: string, clientId: string): Promise<string> {
  await e.kc.call("POST", `/realms/${realm}/clients`, { clientId, publicClient: false, serviceAccountsEnabled: true, standardFlowEnabled: false, directAccessGrantsEnabled: false });
  const [c] = await e.kc.get(`/realms/${realm}/clients?clientId=${clientId}`);
  const user = await e.kc.get(`/realms/${realm}/clients/${c.id}/service-account-user`);
  const admin = await e.kc.get(`/realms/${realm}/roles/admin`);
  await e.kc.call("POST", `/realms/${realm}/users/${user.id}/role-mappings/realm`, [admin]);
  return (await e.kc.get(`/realms/${realm}/clients/${c.id}/client-secret`)).value;
}

async function setUp() {
  log("setting up a disposable identity host and record host");
  destroyIdentityHost();
  record("down", "--volumes", "--remove-orphans");
  identity("up", "-d", "--wait");
  record("up", "-d", "--wait");
  must("node", ["src/cli.ts", "configure"]);
  const e = members.environment();

  // The restore signs in as this client. It lives in the database, so it must exist before any backup.
  const operatorSecret = await serviceAccount(e, "master", "identity-restore-operator");
  const recorderSecret = await members.clientSecret(e, "identity-recorder");

  const db = new pg.Client({ connectionString: OWNER_DB });
  await db.connect();
  await db.query("create role kc_recorder login password 'kc_recorder'; create role kc_restorer login password 'kc_restorer'");
  await db.end();
  must("node", [here("../src/cli.ts"), "install-schema"], here("../"), { RECORD_DATABASE_URL: OWNER_DB, RECORD_RECORDER_ROLE: "kc_recorder", RECORD_RESTORER_ROLE: "kc_restorer" });

  return {
    e,
    recorderEnv: { KC_BASE_URL: base, KC_REALM: "members", KC_RECORDER_CLIENT_ID: "identity-recorder", KC_RECORDER_CLIENT_SECRET: recorderSecret,
      RECORD_DATABASE_URL: `postgres://kc_recorder:kc_recorder@${RECORD_HOST}` },
    restoreEnv: { KC_BASE_URL: base, KC_REALM: "members", KC_OPERATOR_CLIENT_ID: "identity-restore-operator", KC_OPERATOR_CLIENT_SECRET: operatorSecret,
      RECORD_DATABASE_URL: `postgres://kc_restorer:kc_restorer@${RECORD_HOST}` },
  };
}

// ---------------------------------------------------------------- what a member can do

const PASSKEY = "webauthn-passwordless";
const signsIn = async (e: any, username: string, passkey: any) => (await members.walk(e, "game-cli", username, { passkey })).tokens as any;
const usesCode = async (e: any, m: any, code: (n: number) => string) =>
  (await members.walk(e, "game-cli", m.username, { choose: /recovery/i, code })).tokens !== undefined;
const sub = (tokens: any): string => members.decode(tokens.access_token).payload.sub;

async function addPasskey(e: any, m: any): Promise<any> {
  const added = new Authenticator(e.base);
  const w = await members.walk(e, "game-cli", m.username, { passkey: m.passkey, register: added, extra: { kc_action: "webauthn-register-passwordless" } });
  if (!w.tokens) throw new Error(`adding a passkey for ${m.username}: ${members.describeWalk(w)}`);
  return added;
}
async function removePasskey(e: any, m: any, using: any, remove: any): Promise<void> {
  const target = (await members.credentials(e, m.id)).find((c: any) => c.type === PASSKEY && c.userLabel === remove.label);
  const w = await members.walk(e, "game-cli", m.username, { passkey: using, extra: { kc_action: `delete_credential:${target.id}` }, deletion: "accept" });
  if (!w.tokens) throw new Error(`removing a passkey of ${m.username}: ${members.describeWalk(w)}`);
}
const refreshes = async (e: any, token: string) =>
  (await fetch(`${e.issuer}/protocol/openid-connect/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: "game-cli" }) })).status === 200;

const user = async (e: any, id: string): Promise<any> => {
  try { return await e.kc.get(`/realms/members/users/${id}`); } catch (err: any) { if (err.status === 404) return undefined; throw err; }
};

// ---------------------------------------------------------------- scenario: drained

async function drained(ctx: Awaited<ReturnType<typeof setUp>>, dir: string): Promise<void> {
  const { e, recorderEnv, restoreEnv } = ctx;
  log("=== drained: the old service is drained and recorded before the host goes");
  startRecorder(recorderEnv);

  const m: Record<string, any> = {};
  for (const n of ["self", "admin", "code", "deleted", "disabled", "carol", "locked", "reset", "keep"]) m[n] = await members.enrol(e, `${PREFIX}-${n}`);
  const selfSecond = await addPasskey(e, m["self"]);
  const keepSub = sub(await signsIn(e, m["keep"].username, m["keep"].passkey));
  const carolSub = sub(await signsIn(e, m["carol"].username, m["carol"].passkey));

  log("waiting until enrolment is older than the restore's margin");
  await sleep(PAST_MARGIN_MS);
  const offline = (await members.walk(e, "game-cli", m["keep"].username, { passkey: m["keep"].passkey, extra: { scope: "openid offline_access" } })).tokens.refresh_token;
  const dump = join(dir, "drained.dump");
  must("node", ["src/cli.ts", "backup", "--out", dump]);
  log("backup taken; now changing the disposable accounts");

  // Each of these is something the dump does not know about.
  await removePasskey(e, m["self"], selfSecond, m["self"].passkey);
  const adminCred = (await members.credentials(e, m["admin"].id)).find((c: any) => c.type === PASSKEY);
  await e.kc.call("DELETE", `/realms/members/users/${m["admin"].id}/credentials/${adminCred.id}`);
  let usedCode = 0;
  if (!await usesCode(e, m["code"], (n) => { usedCode = n; return m["code"].codes[n - 1]; })) throw new Error("the recovery code did not sign in");
  await e.kc.call("DELETE", `/realms/members/users/${m["deleted"].id}`);
  await e.kc.call("PUT", `/realms/members/users/${m["disabled"].id}`, { ...await user(e, m["disabled"].id), enabled: false });
  // D6's member: adds a passkey, removes the first, and uses a recovery code.
  const carolSecond = await addPasskey(e, m["carol"]);
  await removePasskey(e, m["carol"], carolSecond, m["carol"].passkey);
  if (!await usesCode(e, m["carol"], (n) => m["carol"].codes[n - 1])) throw new Error("carol's recovery code did not sign in");
  for (let i = 0; i < 5; i++) { await usesCode(e, m["locked"], () => "AAAAAAAAAAAA"); await sleep(1500); }
  const lateInvite = await members.enrol(e, `${PREFIX}-late`);
  // The owner resets a member and the member enrols again. A second link is sent and left unused.
  const idp = join(dir, "idp-state");
  const resetOut = must("node", ["src/cli.ts", "reset", m["reset"].username, "--state", idp]);
  const operation = resetOut.match(/operation (\S+):/)![1]!;
  const firstLink = await members.takeLink(members.addressOf(m["reset"].username));
  run("node", ["src/cli.ts", "resend", operation, "--state", idp]);
  const unusedLink = await members.takeLink(members.addressOf(m["reset"].username));
  const resetKey = new Authenticator(e.base);
  if (!(await members.followLink(e, firstLink, resetKey)).enrolled) throw new Error("the reset link did not enrol");
  // Ends the offline session the backup still holds.
  await e.kc.call("POST", `/realms/members/users/${m["keep"].id}/logout`);
  await e.kc.call("DELETE", `/realms/members/users/${m["keep"].id}/consents/game-cli`);

  // Runbook step 2 and 3: the service ends, the recorder gets past it, the old store is retired.
  const serviceEnded = Date.now();
  await recordedThrough(serviceEnded);
  await stopRecorder();
  destroyIdentityHost();
  const storeRetired = Date.now();
  log("old identity host destroyed, containers and volumes; building a fresh one from the dump");
  await freshHost(dump);

  // The control: before the replay, the dump really has brought the removals back.
  const revived = {
    selfPasskey: (await members.credentials(e, m["self"].id)).some((c: any) => c.userLabel === m["self"].passkey.label),
    adminPasskey: (await members.credentials(e, m["admin"].id)).some((c: any) => c.id === adminCred.id),
    deletedAccount: (await user(e, m["deleted"].id)) !== undefined,
    disabledAccount: (await user(e, m["disabled"].id))?.enabled === true,
    offlineSession: await refreshes(e, offline),
  };
  expect(Object.values(revived).every(Boolean), "control: the restored dump alone revives the removals", revived);

  const common = ["--dump", dump, "--service-ended-at", String(serviceEnded), "--store-retired-at", String(storeRetired)];
  const coverage = restoreCli(restoreEnv, ["coverage", ...common]);
  expect(coverage.code === 0 && coverage.report?.complete === true, "the off-host record is complete for this restore", coverage.report);
  const planned = restoreCli(restoreEnv, ["plan", ...common]);
  log(`plan findings: ${JSON.stringify(planned.report?.findings)}`);

  const restoreArgs = ["restore", ...common, "--restore-id", "drained-1", "--member-clients", "game-cli,adventures"];
  const held = restoreCli(restoreEnv, restoreArgs);
  expect(held.report?.outcome === "held", "the first run holds the realm", held.report?.blocking);
  const owed = (held.report?.resetsOwed ?? []).map((x: any) => x.username);
  expect(owed.includes(m["carol"].username), "carol is named as owed a reset", owed);
  expect(owed.includes(m["reset"].username), "the member reset after the backup is owed another reset", owed);
  log(`blocking before resets are accepted: ${JSON.stringify(held.report?.blocking)}`);
  const reopened = restoreCli(restoreEnv, [...restoreArgs, "--reopen", "--accept-resets-owed"]);
  expect(reopened.code === 0 && reopened.report?.outcome === "reopened", "the second run reopens the realm", reopened.report?.blocking);

  const affected = new Set((reopened.report?.applied ?? []).map((x: any) => x.userId));
  for (const x of held.report?.applied ?? []) affected.add(x.userId);
  const unnamed = ["self", "admin", "code", "deleted", "disabled", "carol", "locked", "reset"].filter((n) => !affected.has(m[n].id));
  expect(unnamed.length === 0, "the report names every account the replay touched", unnamed);

  expect(await signsIn(e, m["self"].username, m["self"].passkey) === undefined, "the passkey its owner removed stays removed");
  expect(await signsIn(e, m["self"].username, selfSecond) !== undefined, "that member's other passkey still signs in");
  expect(await signsIn(e, m["admin"].username, m["admin"].passkey) === undefined, "the passkey an admin removed stays removed");
  expect(!await usesCode(e, m["code"], () => m["code"].codes[usedCode - 1]), "the used recovery code stays refused");
  expect(await signsIn(e, m["code"].username, m["code"].passkey) !== undefined, "that member's passkey still signs in");
  expect((await user(e, m["deleted"].id)) === undefined, "the deleted account stays deleted");
  expect((await user(e, m["disabled"].id))?.enabled === false, "the disabled account stays disabled");
  expect((await user(e, m["locked"].id))?.enabled === false, "the temporarily locked account is held disabled");
  expect(!await refreshes(e, offline), "the offline session revoked after the backup is refused");
  const keptNow = await signsIn(e, m["keep"].username, m["keep"].passkey);
  expect(keptNow !== undefined && sub(keptNow) === keepSub, "an untouched member signs in with the same subject");
  expect((await user(e, lateInvite.id)) === undefined, "exposure, as documented: an account enrolled after the backup is gone");

  expect(await signsIn(e, m["reset"].username, m["reset"].passkey) === undefined, "what the owner's reset removed stays removed");
  const stale = await members.followLink(e, unusedLink, new Authenticator(e.base));
  log(`OBSERVED an unused enrolment link sent after the backup, followed after the restore: ${stale.enrolled ? "it still enrols" : `refused (${stale.status})`}`);

  // D6: the owner reset, as the report tells the operator to run it.
  expect(await signsIn(e, m["carol"].username, carolSecond) === undefined && await signsIn(e, m["carol"].username, m["carol"].passkey) === undefined,
    "carol cannot sign in before the reset");
  must("node", ["src/cli.ts", "reset", m["carol"].username, "--state", join(dir, "idp-state-restored")]);
  const newKey = new Authenticator(e.base);
  const link = await members.followLink(e, await members.takeLink(members.addressOf(m["carol"].username)), newKey);
  expect(link.enrolled === true, "carol enrols from the reset link", link.status);
  const after = await signsIn(e, m["carol"].username, newKey);
  expect(after !== undefined && sub(after) === carolSub, "carol keeps the same subject after the reset");
}

// ---------------------------------------------------------------- scenario: lost

async function lost(ctx: Awaited<ReturnType<typeof setUp>>, dir: string): Promise<void> {
  const { e, recorderEnv, restoreEnv } = ctx;
  log("=== lost: the identity host disappears between two polls");
  startRecorder(recorderEnv);
  const victim = await members.enrol(e, `${PREFIX}-lost`);
  log("waiting until the last reopen and the enrolment are older than the margin");
  await sleep(PAST_MARGIN_MS);
  const dump = join(dir, "lost.dump");
  must("node", ["src/cli.ts", "backup", "--out", dump]);
  await recordedThrough(Date.now());

  const victimSub = sub(await signsIn(e, victim.username, victim.passkey));
  const cred = (await members.credentials(e, victim.id)).find((c: any) => c.type === PASSKEY);
  await e.kc.call("DELETE", `/realms/members/users/${victim.id}/credentials/${cred.id}`);
  const serviceEnded = Date.now();
  await stopRecorder();
  destroyIdentityHost();
  const storeRetired = Date.now();
  await freshHost(dump);

  const args = ["restore", "--dump", dump, "--service-ended-at", String(serviceEnded), "--store-retired-at", String(storeRetired),
    "--restore-id", "lost-1", "--member-clients", "game-cli,adventures", "--reopen", "--accept-resets-owed"];
  const r = restoreCli(restoreEnv, args);
  expect(r.code === 2 && r.report?.outcome === "held", "a removal the recorder never read keeps the realm held", r.report?.outcome);
  expect((r.report?.coverage?.gaps ?? []).some((g: any) => g.kind === "tail"), "the report names the unrecorded tail", r.report?.coverage?.gaps);
  expect((await members.credentials(e, victim.id)).some((c: any) => c.id === cred.id), "exposure: that removal is not replayed");
  expect((await e.kc.get("/realms/members")).enabled === false, "members are not let back in");

  const again = restoreCli(restoreEnv, [...args, "--reset-everyone"]);
  expect(again.code === 0 && again.report?.outcome === "reopened", "resetting everyone reopens the realm", again.report?.blocking);
  expect(await signsIn(e, victim.username, victim.passkey) === undefined, "the removal the recorder never read cannot sign in");
  expect((again.report?.resetsOwed ?? []).some((x: any) => x.username === victim.username), "that member is owed a reset", again.report?.resetsOwed);
  must("node", ["src/cli.ts", "reset", victim.username, "--state", join(dir, "idp-state-lost")]);
  const key = new Authenticator(e.base);
  expect((await members.followLink(e, await members.takeLink(members.addressOf(victim.username)), key)).enrolled === true, "they enrol from the reset link");
  const back = await signsIn(e, victim.username, key);
  expect(back !== undefined && sub(back) === victimSub, "and keep the same subject");
}

// ----------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "identity-rehearsal-"));
try {
  const ctx = await setUp();
  await drained(ctx, dir);
  await lost(ctx, dir);
} catch (err) {
  failures.push("the rehearsal did not finish");
  log(`ERROR ${(err as Error).stack ?? err}`);
} finally {
  await stopRecorder();
  if (!process.env["REHEARSAL_KEEP"]) {
    destroyIdentityHost();
    record("down", "--volumes", "--remove-orphans");
  }
  rmSync(dir, { recursive: true, force: true });
}
log(failures.length === 0 ? "rehearsal passed" : `rehearsal FAILED: ${failures.length} check(s): ${failures.join("; ")}`);
process.exitCode = failures.length === 0 ? 0 : 1;
