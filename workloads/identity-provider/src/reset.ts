/**
 * The owner reset as a resumable operation (decided 2026-11-30), for either realm. A reset is several
 * admin requests that each commit on their own and cannot be undone together, so it is journalled
 * (`journal.ts`): the record is written before the first request, and again at each step, and a later
 * command in a new process continues from the record. The steps, in order:
 *
 *   disable  the account is disabled (the full representation read and written back) and read back
 *            disabled, so nothing can sign in or enrol while the rest happens;
 *   revoke   every session is ended, then every client grant (which ends its offline tokens) and every
 *            credential is removed; then the account is read back with no credential, grant or session
 *            and still disabled. A 404 counts as gone only once the account is read back present and
 *            the thing is no longer listed. Only then is the account `secured`;
 *   enable   the account is enabled again (if it was enabled before) and read back enabled;
 *   mail     one enrolment email is asked for; the attempt is written as `sending` before the request,
 *            and its outcome after (classified as `invite` classifies it).
 *
 * The operation then waits in `mail` until the member enrols. `status` reads it and the account and
 * changes neither; `resume` continues an unfinished operation and never sends a second email; `resend`
 * looks at the account and, while nothing has been enrolled, asks for one more email. Before any email
 * the account is looked at, and the operation stops instead of acting when the account is gone, its
 * address has changed, it was disabled after the reset enabled it (a suspension is never undone), or
 * only part of the enrolment was registered; it completes when both a passkey and recovery codes are
 * registered. No destructive step runs once the operation has reached `mail`.
 *
 * An operation acts only on the Keycloak instance, realm and account its record names. A new reset
 * refuses while an earlier operation on the account is unfinished, and refuses an account that is
 * already disabled (a suspension, or a reset whose record was lost).
 *
 * An invitation (S16) is the same kind of operation with one step before `mail`:
 *
 *   create   the account is created with the address the link goes to. The record is written before
 *            the request, with no account id, and the id once Keycloak names it.
 *
 * The record holds the username and address only as fingerprints, so an invitation interrupted before
 * it learnt the id is continued with `resume ID --username U --email A`, checked against them. When
 * that finds an account under the username, whether this invitation made it is not known: it is
 * reported, never adopted, and `resume ID --account UUID` continues with it once the owner has
 * confirmed it (refused unless its username and address match the record). An account with the
 * username and another address stops the invitation. Nothing deletes an account. From `mail` on, an
 * invitation is settled, resumed and resent as a reset is.
 */
import { AdminError, KeycloakAdmin, UncertainRequestError } from "./admin.ts";
import { Journal, PENDING, fingerprint, lockKey } from "./journal.ts";
import type { MailAttempt, OperationKind, ResetRecord } from "./journal.ts";
import { createMember, findMember, invitee, linkPath, mailOutcome, sendLink, usersPath } from "./members.ts";
import type { RealmDefinition } from "./realm.ts";

/** The command was refused before it did anything to an account. */
export class ResetRefused extends Error {}

/** Test and CLI seams. */
export interface Hooks {
  /** Called once the new operation's first record is written, before any request that changes the account. */
  started?: (record: ResetRecord) => void;
  /** Called after every record write; throwing ends the command there, as a crash would. */
  checkpoint?: (record: ResetRecord) => void;
}

/** What the account looks like now, as far as the operation cares. */
export type Observation =
  | { account: "missing" }
  | { account: "present"; enabled: boolean; address: "unchanged" | "changed"; enrolment: "none" | "partial" | "complete"; sessions: number };

const PASSKEY = "webauthn-passwordless";
const CODES = "recovery-authn-codes";

const enc = encodeURIComponent;
const now = (): string => new Date().toISOString();
/** Errors are written to the record; an address in one (from Keycloak's answer) is not. */
const redact = (text: string): string => text.replace(/[^\s@"'<>]+@[^\s@"'<>]+/g, "<address>");

interface FullUser {
  id: string;
  username: string;
  email?: string;
  enabled: boolean;
  [key: string]: unknown;
}

/** The operation stops for the owner, with this reason; nothing more is done. */
class Stop extends Error {}

class Operation {
  record: ResetRecord;
  readonly kc: KeycloakAdmin;
  private readonly journal: Journal;
  private readonly hooks: Hooks;
  /** An invitation's username and address, given again by the owner, for the create step. */
  given?: { username: string; email: string };

  constructor(kc: KeycloakAdmin, journal: Journal, record: ResetRecord, hooks: Hooks) {
    this.kc = kc;
    this.journal = journal;
    this.record = record;
    this.hooks = hooks;
  }

  get base(): string {
    return `/realms/${enc(this.record.realm)}/users/${enc(this.record.user)}`;
  }

  save(patch: Partial<ResetRecord>): ResetRecord {
    this.record = this.journal.write({ ...this.record, ...patch });
    this.hooks.checkpoint?.(this.record);
    return this.record;
  }

  note(text: string): void {
    this.save({ notes: [...this.record.notes, `${now()} ${text}`] });
  }

  /** The account's full representation, or undefined when Keycloak answers 404 for it. */
  async user(): Promise<FullUser | undefined> {
    const r = await this.kc.raw("GET", this.base);
    if (r.status === 404) return undefined;
    if (r.status < 200 || r.status >= 300) throw new AdminError(r.status, "GET", this.base, r.body);
    return JSON.parse(r.body) as FullUser;
  }

  async present(): Promise<FullUser> {
    const u = await this.user();
    if (!u) throw new Stop("the account no longer exists in the realm; nothing was done to any other account");
    return u;
  }

  /** Writes the whole representation back with `enabled` changed, and reads it back. */
  async setEnabled(u: FullUser, enabled: boolean): Promise<void> {
    await this.kc.call("PUT", this.base, { ...u, enabled });
    const after = await this.present();
    if (after.enabled !== enabled) throw new Error(`Keycloak accepted the update, but the account reads back ${after.enabled ? "enabled" : "disabled"}`);
  }

  list<T>(what: "credentials" | "consents" | "sessions"): Promise<T[]> {
    return this.kc.get<T[]>(`${this.base}/${what}`);
  }

  /**
   * Removes one thing from the account. A 404 counts as removed only when the account is still there
   * and the thing is no longer listed; anything else that is not 2xx throws.
   */
  async remove(path: string, stillThere: () => Promise<boolean>): Promise<void> {
    const r = await this.kc.raw("DELETE", path);
    if (r.status >= 200 && r.status < 300) return;
    if (r.status !== 404) throw new AdminError(r.status, "DELETE", path, r.body);
    await this.present();
    if (await stillThere()) throw new Error(`Keycloak answered 404 to DELETE ${path}, but it is still on the account`);
  }
}

async function disable(op: Operation): Promise<void> {
  const u = await op.present();
  // Found disabled on resume: this operation's request landed and its answer, or the record after it, did not.
  if (u.enabled) await op.setEnabled(u, false);
  op.save({ phase: "revoke" });
}

async function revoke(op: Operation): Promise<void> {
  const u = await op.present();
  if (u.enabled) {
    await op.setEnabled(u, false);
    op.note("found the account enabled while its revocation was unfinished, and disabled it again");
  }
  // Logout ends the sessions and refuses refresh tokens issued before it; removing each client's
  // grant ends the offline sessions, which a logout leaves in place.
  await op.kc.call("POST", `${op.base}/logout`);
  const grants = await op.list<{ clientId: string }>("consents");
  const credentials = await op.list<{ id: string; type: string }>("credentials");
  const known = new Set(op.record.found.credentials.map((c) => c.id));
  op.save({
    found: {
      credentials: [...op.record.found.credentials, ...credentials.filter((c) => !known.has(c.id)).map(({ id, type }) => ({ id, type }))],
      consents: [...new Set([...op.record.found.consents, ...grants.map((g) => g.clientId)])],
    },
  });
  for (const g of grants)
    await op.remove(`${op.base}/consents/${enc(g.clientId)}`, async () => (await op.list<{ clientId: string }>("consents")).some((x) => x.clientId === g.clientId));
  for (const c of credentials)
    await op.remove(`${op.base}/credentials/${enc(c.id)}`, async () => (await op.list<{ id: string }>("credentials")).some((x) => x.id === c.id));

  const left: string[] = [];
  const n = (await op.list("credentials")).length;
  if (n) left.push(`${n} credential(s)`);
  const g = (await op.list("consents")).length;
  if (g) left.push(`${g} client grant(s)`);
  const s = (await op.list("sessions")).length;
  if (s) left.push(`${s} session(s)`);
  if ((await op.present()).enabled) left.push("the account is enabled");
  if (left.length) throw new Error(`the revocation did not hold: ${left.join(", ")} still there; the operation stays at revoke`);
  op.save({ phase: "enable", secured: now() });
}

async function enable(op: Operation): Promise<void> {
  const u = await op.present();
  if (op.record.originallyEnabled && !u.enabled) await op.setEnabled(u, true);
  op.save({ phase: "mail" });
}

/**
 * Creates an invitation's account, after looking the username up: an account found there is reported
 * and never adopted, since this invitation may not have made it.
 */
async function create(op: Operation): Promise<void> {
  const { id, realm } = op.record;
  const given = op.given;
  if (!given)
    throw new ResetRefused(
      `operation ${id} has not learnt its account's id, and its record holds the username and address only as fingerprints; \`resume ${id} --username USERNAME --email ADDRESS\` continues it`,
    );
  const found = await findMember(op.kc, realm, given.username);
  if (found) {
    if (!found.email || fingerprint(id, found.email.toLowerCase()) !== op.record.emailFingerprint)
      throw new Stop(`an account with this invitation's username exists with another address (${found.id}); this invitation adopts nothing, creates nothing and sends nothing to it`);
    op.note(`found account ${found.id} under this invitation's username and address; whether this invitation created it is not known, so it was not adopted`);
    throw new ResetRefused(
      `an account with this invitation's username and address exists (${found.id}), and whether this invitation created it is not known, so it is not adopted; if it is this invitation's, \`resume ${id} --account ${found.id}\` continues with it`,
    );
  }
  let user: string | undefined;
  try {
    user = await createMember(op.kc, realm, given.username, given.email);
  } catch (e) {
    if (e instanceof AdminError && e.path === usersPath(realm)) {
      if (e.status >= 400 && e.status < 500) throw new Stop(`Keycloak refused the create (${e.status}: ${redact(e.body.slice(0, 200))}); no account was made`);
      op.note(`Keycloak answered the create ${e.status}; whether it took effect is unknown, and resume looks the username up`);
    }
    throw e;
  }
  if (!user) {
    op.note("Keycloak answered the create without naming an account of this realm; resume looks the username up");
    throw new Error("Keycloak answered the create without naming the new account");
  }
  op.save({ user, phase: "mail" });
}

/** Looks at the account without changing it. */
async function inspect(kc: KeycloakAdmin, record: ResetRecord): Promise<Observation> {
  const op = new Operation(kc, undefined as unknown as Journal, record, {});
  const u = await op.user();
  if (!u) return { account: "missing" };
  const old = new Set(record.found.credentials.map((c) => c.id));
  const types = new Set((await op.list<{ id: string; type: string }>("credentials")).filter((c) => !old.has(c.id)).map((c) => c.type));
  const sessions = (await op.list("sessions")).length;
  const address = u.email && fingerprint(record.id, u.email) === record.emailFingerprint ? "unchanged" : "changed";
  const enrolment = types.has(PASSKEY) && types.has(CODES) ? "complete" : types.has(PASSKEY) || types.has(CODES) ? "partial" : "none";
  return { account: "present", enabled: u.enabled, address, enrolment, sessions };
}

/** What an operation waiting on enrolment should become, given the account as it is now. */
function verdict(o: Observation, kind: OperationKind): { phase: "mail" } | { phase: "completed" } | { phase: "stopped"; stop: string } {
  if (o.account === "missing") return { phase: "stopped", stop: "the account no longer exists in the realm" };
  if (o.address === "changed") return { phase: "stopped", stop: `the account's address changed since the ${kind === "invite" ? "invitation" : "reset"} began; nothing was sent to it, and a new reset is the owner's call once the address is confirmed` };
  if (o.enrolment === "complete") return { phase: "completed" };
  if (o.enrolment === "partial") return { phase: "stopped", stop: "partial enrolment: only one of a passkey and recovery codes was registered; the owner has to look at the account before anything more is sent or removed" };
  if (!o.enabled)
    return {
      phase: "stopped",
      stop: kind === "invite" ? "the account was disabled after the invitation created it; the invitation does not undo a suspension" : "the account was disabled after the reset enabled it again; the reset does not undo a suspension",
    };
  return { phase: "mail" };
}

/** Settles a waiting operation by looking at the account; true when it is now completed or stopped. */
async function settle(op: Operation): Promise<boolean> {
  const v = verdict(await inspect(op.kc, op.record), op.record.kind);
  if (v.phase === "mail") return false;
  op.save(v.phase === "stopped" ? { phase: "stopped", stop: v.stop } : { phase: "completed" });
  return true;
}

async function send(op: Operation): Promise<void> {
  const at = now();
  const before = op.record.mail;
  op.save({ mail: [...before, { at, submission: "sending" }] });
  let attempt: MailAttempt;
  try {
    await sendLink(op.kc, op.record.realm, op.record.user);
    attempt = { at, submission: "acknowledged" };
  } catch (e) {
    const o = mailOutcome(e, linkPath(op.record.realm, op.record.user));
    attempt = { at, submission: o.submission, cause: redact(o.cause) };
  }
  op.save({ mail: [...before, attempt] });
}

async function drive(op: Operation, mode: "start" | "resume" | "resend"): Promise<ResetRecord> {
  try {
    for (;;) {
      switch (op.record.phase) {
        case "create":
          await create(op);
          break;
        case "disable":
          await disable(op);
          break;
        case "revoke":
          await revoke(op);
          break;
        case "enable":
          await enable(op);
          break;
        case "mail":
          if (await settle(op)) return op.record;
          // `resume` sends only the first email; whether an earlier one went out is the owner's call.
          if (mode === "resend" || op.record.mail.length === 0) await send(op);
          return op.record;
        default:
          return op.record;
      }
    }
  } catch (e) {
    if (e instanceof Stop) return op.save({ phase: "stopped", stop: e.message });
    // A change whose answer was lost may or may not have taken effect. The operation stays at its
    // step, and `resume` looks at the account before it acts again; the record says so.
    if (e instanceof UncertainRequestError) {
      try {
        op.note(`${e.method} ${e.path} got no complete answer; whether it took effect is unknown, and resume continues from ${op.record.phase}`);
      } catch {
        // The record could not be written either; the command still fails with the lost answer.
      }
    }
    throw e;
  }
}

/** Refuses, before any request, an operation that belongs to another Keycloak or another realm. */
function bind(kc: KeycloakAdmin, record: ResetRecord, realm: string | undefined): void {
  if (kc.baseUrl !== record.instance) throw new ResetRefused(`operation ${record.id} belongs to the Keycloak instance at ${record.instance}, not ${kc.baseUrl}; nothing was done`);
  if (realm !== undefined && realm !== record.realm) throw new ResetRefused(`operation ${record.id} is in realm ${record.realm}, not ${realm}; nothing was done`);
}

/**
 * Starts a reset of the member with this username. Refuses (`ResetRefused`, nothing done) a member
 * that does not exist, has no address or is disabled, or has an unfinished reset; an earlier reset
 * that is only waiting on enrolment is first settled from the account. Otherwise writes the record
 * before anything else, and answers the record as it stands when the command ends.
 */
export async function reset(kc: KeycloakAdmin, journal: Journal, def: RealmDefinition, username: string, hooks: Hooks = {}): Promise<ResetRecord> {
  const realm = def.realm.realm;
  const member = await findMember(kc, realm, username);
  if (!member) throw new ResetRefused(`${username} does not exist in realm ${realm}`);
  return journal.withLock(kc.baseUrl, realm, member.id, async () => {
    for (const earlier of journal.pendingFor(kc.baseUrl, realm, { user: member.id, username })) {
      const what = `an earlier ${earlier.kind === "invite" ? "invitation" : "reset"} of ${username} in ${realm} (operation ${earlier.id})`;
      if (earlier.phase !== "mail")
        throw new ResetRefused(
          earlier.phase === "create"
            ? `${what} is unfinished at create; \`status ${earlier.id}\` shows how to continue it`
            : `${what} is unfinished at ${earlier.phase}; \`resume ${earlier.id}\` continues it`,
        );
      const op = new Operation(kc, journal, earlier, {});
      if (!(await settle(op))) throw new ResetRefused(`${what} sent a link that has not been used; \`status ${earlier.id}\` shows it, \`resend ${earlier.id}\` asks for another`);
    }
    const probe = new Operation(kc, journal, { realm, user: member.id } as ResetRecord, {});
    const user = await probe.user();
    if (!user) throw new ResetRefused(`${username} does not exist in realm ${realm}`);
    if (!user.email) throw new ResetRefused(`${username} in realm ${realm} has no address to send the link to`);
    if (!user.enabled)
      throw new ResetRefused(`${username} in realm ${realm} is disabled; a reset does not act on a disabled account (a suspension, or a reset whose record was lost), so look at it in the Admin Console first`);
    const id = Journal.newId();
    const at = now();
    const record = journal.create({
      version: 1,
      id,
      kind: "reset",
      instance: kc.baseUrl,
      realm,
      user: user.id,
      usernameFingerprint: fingerprint(id, user.username),
      emailFingerprint: fingerprint(id, user.email),
      originallyEnabled: user.enabled,
      phase: "disable",
      started: at,
      updated: at,
      found: { credentials: [], consents: [] },
      mail: [],
      notes: [],
    });
    hooks.started?.(record);
    hooks.checkpoint?.(record);
    return drive(new Operation(kc, journal, record, hooks), "start");
  });
}

/**
 * Starts an invitation: an enabled account with this username and address and no credential, and an
 * enrolment email to it. Refuses (`ResetRefused`, nothing done) a username or address that will not
 * do, a username with a pending operation, and a username that exists. Otherwise writes the record
 * before the create request, and answers the record as it stands when the command ends.
 */
export async function invite(kc: KeycloakAdmin, journal: Journal, def: RealmDefinition, username: string, email: string, hooks: Hooks = {}): Promise<ResetRecord> {
  const realm = def.realm.realm;
  let who: { username: string; email: string };
  try {
    who = invitee(username, email);
  } catch (e) {
    throw new ResetRefused(e instanceof Error ? e.message : String(e));
  }
  return journal.withLock(kc.baseUrl, realm, lockKey.username(who.username), async () => {
    const earlier = journal.pendingFor(kc.baseUrl, realm, { username: who.username })[0];
    if (earlier)
      throw new ResetRefused(`an earlier ${earlier.kind === "invite" ? "invitation" : "reset"} of ${username} in ${realm} is pending at ${earlier.phase} (operation ${earlier.id}); \`status ${earlier.id}\` shows it`);
    if (await findMember(kc, realm, who.username)) throw new ResetRefused(`${username} already exists in realm ${realm}; \`reset ${username}\` sends a new link to an existing account`);
    const id = Journal.newId();
    const at = now();
    const record = journal.create({
      version: 1,
      id,
      kind: "invite",
      instance: kc.baseUrl,
      realm,
      user: "",
      usernameFingerprint: fingerprint(id, who.username),
      emailFingerprint: fingerprint(id, who.email),
      originallyEnabled: true,
      phase: "create",
      started: at,
      updated: at,
      found: { credentials: [], consents: [] },
      mail: [],
      notes: [],
    });
    hooks.started?.(record);
    hooks.checkpoint?.(record);
    return journal.withLock(kc.baseUrl, realm, lockKey.operation(id), () => {
      const op = new Operation(kc, journal, record, hooks);
      op.given = who;
      return drive(op, "start");
    });
  });
}

export interface Continue {
  /** The realm the caller expects; refused when the record names another. */
  realm?: string;
  /** An invitation that has not learnt its account: its username and address, given again. */
  username?: string | undefined;
  email?: string | undefined;
  /** An invitation that has not learnt its account: the account the owner confirmed is its own. */
  account?: string | undefined;
  hooks?: Hooks;
}

/**
 * Holds the operation's locks: a reset's account; an invitation's own key, and its account's once
 * known (so it and a reset of that account do not run at once).
 */
function locked<T>(journal: Journal, record: ResetRecord, work: () => Promise<T>): Promise<T> {
  const { instance, realm } = record;
  if (record.kind === "reset") return journal.withLock(instance, realm, record.user, work);
  return journal.withLock(instance, realm, lockKey.operation(record.id), () => (record.user ? journal.withLock(instance, realm, record.user, work) : work()));
}

/** Takes what the owner gave for an invitation that has not learnt its account, checked against the record. */
const flagsRefused = (r: ResetRecord): ResetRefused =>
  new ResetRefused(`operation ${r.id} is ${r.kind === "invite" ? "an invitation" : "a reset"} at ${r.phase}; --username, --email and --account are only for resuming an invitation that has not learnt its account`);

const anyFlag = (opts: Continue): boolean => opts.username !== undefined || opts.email !== undefined || opts.account !== undefined;

async function confirm(op: Operation, opts: Continue): Promise<void> {
  const r = op.record;
  const given = opts.username !== undefined || opts.email !== undefined;
  if (!anyFlag(opts)) return;
  if (r.kind !== "invite" || r.phase !== "create") throw flagsRefused(r);
  if (given && opts.account !== undefined) throw new ResetRefused("give --username and --email, or --account, not both");
  if (given) {
    if (opts.username === undefined || opts.email === undefined) throw new ResetRefused("give both --username and --email");
    let who: { username: string; email: string };
    try {
      who = invitee(opts.username, opts.email);
    } catch (e) {
      throw new ResetRefused(e instanceof Error ? e.message : String(e));
    }
    if (fingerprint(r.id, who.username) !== r.usernameFingerprint || fingerprint(r.id, who.email) !== r.emailFingerprint)
      throw new ResetRefused(`the username and address given are not the ones operation ${r.id} was started with; nothing was done`);
    op.given = who;
    return;
  }
  const account = opts.account!;
  const u = await new Operation(op.kc, undefined as unknown as Journal, { ...r, user: account }, {}).user();
  if (!u) throw new ResetRefused(`there is no account ${account} in realm ${r.realm}; nothing was done`);
  if (fingerprint(r.id, u.username) !== r.usernameFingerprint || !u.email || fingerprint(r.id, u.email.toLowerCase()) !== r.emailFingerprint)
    throw new ResetRefused(`account ${account} does not have the username and address operation ${r.id} was started with; nothing was adopted`);
  op.save({ user: account, phase: "mail", notes: [...r.notes, `${now()} account ${account} confirmed by the owner as this invitation's`] });
}

/** Continues an unfinished operation from its record. Never sends a second email. */
export async function resume(kc: KeycloakAdmin, journal: Journal, id: string, opts: Continue = {}): Promise<ResetRecord> {
  const first = journal.read(id);
  bind(kc, first, opts.realm);
  return locked(journal, first, async () => {
    const op = new Operation(kc, journal, journal.read(id), opts.hooks ?? {});
    await confirm(op, opts);
    return drive(op, "resume");
  });
}

/**
 * Asks for one more enrolment email for an operation waiting on enrolment, after looking at the
 * account. Removes nothing. Refuses an operation that is unfinished (resume it first) or ended.
 */
export async function resend(kc: KeycloakAdmin, journal: Journal, id: string, opts: Continue = {}): Promise<ResetRecord> {
  const first = journal.read(id);
  bind(kc, first, opts.realm);
  return locked(journal, first, async () => {
    const record = journal.read(id);
    if (anyFlag(opts)) throw flagsRefused(record);
    if (record.phase !== "mail") {
      throw new ResetRefused(
        PENDING.includes(record.phase)
          ? `operation ${id} is unfinished at ${record.phase}; \`resume ${id}\` first`
          : `operation ${id} is ${record.phase}; nothing is sent for it`,
      );
    }
    return drive(new Operation(kc, journal, record, opts.hooks ?? {}), "resend");
  });
}

/** The record and the account as they are now; changes neither. No account read for another instance. */
export async function status(kc: KeycloakAdmin, journal: Journal, id: string): Promise<{ record: ResetRecord; observed?: Observation }> {
  const record = journal.read(id);
  if (kc.baseUrl !== record.instance) return { record };
  return { record, observed: await inspect(kc, record) };
}

/** 0 when nothing waits on the owner (the email was accepted, or the member enrolled); otherwise 1. */
export function exitCode(r: ResetRecord): number {
  return r.phase === "completed" || (r.phase === "mail" && r.mail.at(-1)?.submission === "acknowledged") ? 0 : 1;
}

const attemptLine = (a: MailAttempt, i: number): string =>
  `email ${i + 1} at ${a.at}: ${a.submission === "sending" ? "unknown (no outcome was recorded)" : a.submission}${a.cause ? ` (${a.cause})` : ""}`;

/** What the owner reads about an operation. Holds no address, username or link. */
export function describe(r: ResetRecord, observed?: Observation): string[] {
  const what = r.kind === "invite" ? (r.user ? `invitation of account ${r.user}` : "invitation, account not yet known") : `reset of account ${r.user}`;
  const lines = [`operation ${r.id}: ${what} in realm ${r.realm} at ${r.instance}, started ${r.started}`];
  lines.push(`phase ${r.phase}${r.secured ? `; secured at ${r.secured}` : ""}`);
  if (r.found.credentials.length || r.found.consents.length)
    lines.push(`removed ${r.found.credentials.length} credential(s)${r.found.credentials.length ? ` (${[...new Set(r.found.credentials.map((c) => c.type))].join(", ")})` : ""}${r.found.consents.length ? `, and the grants and offline tokens of ${r.found.consents.join(", ")}` : ""}`);
  r.mail.forEach((a, i) => lines.push(attemptLine(a, i)));
  for (const n of r.notes) lines.push(`note: ${n}`);
  if (observed)
    lines.push(
      observed.account === "missing"
        ? "the account no longer exists"
        : `the account now: ${observed.enabled ? "enabled" : "disabled"}, address ${observed.address}, enrolment ${observed.enrolment}, ${observed.sessions} session(s)`,
    );
  const last = r.mail.at(-1)?.submission;
  switch (r.phase) {
    case "create":
      lines.push(
        `unfinished before Keycloak named the account: \`resume ${r.id} --username USERNAME --email ADDRESS\` continues it (the record holds neither in the clear); when resume reports an account under the username, \`resume ${r.id} --account UUID\` continues with it once you have confirmed it is this invitation's`,
      );
      break;
    case "disable":
    case "revoke":
    case "enable":
      lines.push(`unfinished: \`resume ${r.id}\` continues it`);
      break;
    case "mail":
      if (!last) lines.push(`no email asked for yet: \`resume ${r.id}\` asks for it`);
      else if (last === "acknowledged") lines.push(`waiting on enrolment: Keycloak accepted the email for sending, which does not confirm it reached the inbox; \`status ${r.id}\` shows whether the member enrolled, \`resend ${r.id}\` asks for another`);
      else if (last === "rejected" || last === "not-attempted") lines.push(`no link is out: once the cause is fixed, \`resend ${r.id}\` asks for it`);
      else lines.push(`a link may be out: find out before \`resend ${r.id}\`, because a second link would be valid alongside the first`);
      break;
    case "completed":
      lines.push(`completed: the member enrolled a passkey and recovery codes${r.kind === "reset" ? " again" : ""}`);
      break;
    case "stopped":
      lines.push(`stopped: ${r.stop ?? "no reason recorded"}; this operation does nothing more`);
      break;
  }
  return lines;
}
