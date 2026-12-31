/**
 * The invitation service: the `invite` operation (`reset.ts`, S16) behind a small HTTP API, so a
 * consumer's own admin page approves a member request in one step instead of the owner running the
 * CLI (decided 2026-12-20, `design/g3/90-decisions.md`). It runs inside the identity-provider stack,
 * on a network the consumer joins, and is never published.
 *
 * What it adds to the operation, and nothing more:
 *
 * - **A caller key.** The consumer names each invitation by its own request id. A second `POST` with
 *   the same id continues that invitation instead of starting another, so a double click, a retry or
 *   a lost answer never creates a second account or sends a second email. The key maps to the
 *   operation through a file in the state directory holding only a hash of the key and the
 *   operation id.
 * - **One realm.** A service serves `members` or `academy` (`INVITE_REALM`), and acts only on records
 *   of its own Keycloak, realm and kind `invite`. Its view of the journal refuses any other record at
 *   every read, the one made under an operation's lock included; one stops the start, and stops every
 *   later start and resend. `owner.json` in the state directory names the Keycloak and realm, so a
 *   second service pointed at the same volume stops even while it holds no record.
 * - **Readiness.** `/readyz` says whether the client secret gets a token that can create accounts.
 * - **A username.** The members realm signs in by username; the consumer only has an address. The
 *   username is derived from the address's local part, with a number added when it is taken
 *   (`usernameCandidates`). It is never stored: the operation's record holds the username's salted
 *   fingerprint, and the candidates are matched against it when an interrupted create is resumed.
 * - **A bearer secret and a daily cap.** The secret lets a caller start, continue and resend
 *   invitations of the service's realm, and nothing else: it cannot read, reset, disable or delete an
 *   account. The cap bounds what a leaked secret can do.
 *
 * Durability, resend, expiry and every outcome are the operation's, unchanged: one email per start,
 * never a second one on a retry whose earlier answer was lost (`resend` is the explicit way to ask for
 * one), and nothing deleted. Requests are handled one at a time.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";

import { AdminError, KeycloakAdmin, NoAnswerError, UncertainRequestError } from "./admin.ts";
import { Journal, JournalError, LockedError, fingerprint } from "./journal.ts";
import type { OperationRecord } from "./journal.ts";
import { findMember, invitee } from "./members.ts";
import type { RealmDefinition } from "./realm.ts";
import { ResetRefused, invite, resend, resume } from "./reset.ts";

/** The realms a service may invite into. Operators are never invited through a service. */
export const INVITE_REALMS = ["members", "academy"] as const;
export type InviteRealm = (typeof INVITE_REALMS)[number];

/** `INVITE_REALM` as a realm: absent means `members`; anything else but the two is refused. */
export function inviteRealm(value: string | undefined): InviteRealm {
  if (value === undefined) return "members";
  if ((INVITE_REALMS as readonly string[]).includes(value)) return value as InviteRealm;
  throw new Error(`INVITE_REALM takes ${INVITE_REALMS.join(" or ")}, not ${JSON.stringify(value)}`);
}

/** A secret shorter than this is refused at start. */
export const MIN_SECRET_LENGTH = 32;
/** Invitations started in any 24 hours, unless the deployment sets another. */
export const DEFAULT_DAILY_LIMIT = 20;
/** Numbers tried after the bare local part: `name`, `name2` … `name99`. */
const MAX_SUFFIX = 99;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_BODY_BYTES = 4096;
const DAY_MS = 86_400_000;

/**
 * Where an invitation stands, as the consumer needs it:
 *
 * - `invited`: Keycloak accepted the enrolment email for sending.
 * - `enrolled`: the member registered a passkey and recovery codes.
 * - `unsent`: the account exists and no link is out (Keycloak refused the email, or it was never
 *   sent). A `POST` with the same key asks for it again.
 * - `unknown`: an answer was lost, so a link may or may not be out. A `POST` with the same key does
 *   not send another; `resend` does, alongside the one that may be out.
 * - `failed`: the operation stopped and needs the owner (the reason is in `detail`).
 */
export type InviteState = "invited" | "enrolled" | "unsent" | "unknown" | "failed";

export interface InviteAnswer {
  requestId: string;
  operation: string;
  state: InviteState;
  /** The username, when this request learnt it (a start or a resumed create). */
  username?: string;
  detail?: string;
}

/** The caller is refused (an HTTP status other than 200, and why). */
export class InviteRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The usernames an address may become, in the order they are tried. The local part, lower case, with
 * any `+tag` dropped and every run of other characters made a `-`, cut to leave room for a number, and
 * `member` when nothing usable is left; then the same with 2 to 99 added.
 */
export function usernameCandidates(email: string): string[] {
  const local = (email.split("@")[0] ?? "").toLowerCase().replace(/\+.*$/, "");
  let base = local
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 60)
    .replace(/[^a-z0-9]+$/, "");
  if (base.length < 2) base = base ? `${base}-member` : "member";
  return [base, ...Array.from({ length: MAX_SUFFIX - 1 }, (_, i) => `${base}${i + 2}`)];
}

export function stateOf(r: OperationRecord): { state: InviteState; detail?: string } {
  if (r.phase === "completed") return { state: "enrolled" };
  if (r.phase === "stopped") return { state: "failed", detail: r.stop ?? "the operation stopped" };
  if (r.phase === "create") return { state: "unknown", detail: "the account's creation was not confirmed" };
  const last = r.mail.at(-1);
  if (r.phase === "mail" && last?.submission === "acknowledged") return { state: "invited" };
  if (r.phase === "mail" && (last === undefined || last.submission === "rejected" || last.submission === "not-attempted"))
    return { state: "unsent", ...(last?.cause ? { detail: last.cause } : {}) };
  return { state: "unknown", detail: "the enrolment email's answer was lost; a link may be on its way" };
}

const keyHash = (requestId: string): string => createHash("sha256").update(`invite-request\0${requestId}`).digest("hex");

export interface InviteServiceOptions {
  dailyLimit?: number;
  now?: () => number;
}

export class InviteService {
  private readonly kc: KeycloakAdmin;
  private readonly journal: Journal;
  private readonly def: RealmDefinition;
  private readonly dailyLimit: number;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(kc: KeycloakAdmin, journal: Journal, def: RealmDefinition, options: InviteServiceOptions = {}) {
    this.kc = kc;
    this.journal = journal.restricted((r) => this.own(r));
    this.def = def;
    this.dailyLimit = options.dailyLimit ?? DEFAULT_DAILY_LIMIT;
    this.now = options.now ?? Date.now;
    mkdirSync(this.keys, { recursive: true, mode: 0o700 });
    // A journal holding another realm's or instance's work is the wrong volume: refuse to start on it.
    this.journal.list();
    this.claim();
  }

  /**
   * Names this service on its state directory the first time, and refuses a directory that names
   * another. A journal written before the marker is claimed once its records have been accepted.
   */
  private claim(): void {
    const path = join(this.journal.dir, "owner.json");
    const mine = JSON.stringify({ instance: this.kc.baseUrl, realm: this.realm });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, mine, { mode: 0o600 });
    try {
      linkSync(temp, path); // fails when the marker exists, so two starts cannot both claim
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      unlinkSync(temp);
    }
    const held = readFileSync(path, "utf8");
    if (held !== mine) throw new Error(`${path} says this state directory belongs to ${held}, not ${mine}; each service keeps its own`);
  }

  /** Refuses a record that is not this service's own: its Keycloak, its realm and an invitation. */
  private own(r: OperationRecord): void {
    if (r.instance !== this.kc.baseUrl || r.realm !== this.realm || r.kind !== "invite") {
      throw new InviteRefused(409, "foreign_record", `operation ${r.id} is a ${r.kind} in realm ${r.realm} of ${r.instance}; this service invites into realm ${this.realm} of ${this.kc.baseUrl}. Nothing was done`);
    }
  }

  /**
   * Whether the client secret gets a token whose account can see and create users in this realm: one
   * token and one read, of the service account itself. It says nothing about why not.
   */
  async ready(): Promise<boolean> {
    try {
      const id = await this.kc.subject();
      const account = await this.kc.get<{ access?: { manage?: boolean } }>(`/realms/${encodeURIComponent(this.realm)}/users/${encodeURIComponent(id)}`);
      return account.access?.manage === true;
    } catch {
      return false;
    }
  }

  private get realm(): string {
    return this.def.realm.realm;
  }

  private get keys(): string {
    return join(this.journal.dir, "invite-keys");
  }

  /** One request at a time: the journal's locks would refuse an overlap, and a refusal is not useful here. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private operationFor(requestId: string): OperationRecord | undefined {
    const path = join(this.keys, `${keyHash(requestId)}.json`);
    if (!existsSync(path)) return undefined;
    const { operation } = JSON.parse(readFileSync(path, "utf8")) as { operation: string };
    return this.journal.read(operation);
  }

  private remember(requestId: string, operation: string): void {
    const path = join(this.keys, `${keyHash(requestId)}.json`);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ operation }), { mode: 0o600 });
    renameSync(temp, path);
  }

  private answer(requestId: string, r: OperationRecord, username?: string): InviteAnswer {
    return { requestId, operation: r.id, ...stateOf(r), ...(username ? { username } : {}) };
  }

  /**
   * Runs one step of the operation and answers the record as it stands after it. Once the invitation
   * has a record, a step that failed (an answer lost, a 5xx, Keycloak unreachable, a refusal) is already
   * reflected in it, since the operation writes before it rethrows, so it is answered as the record says,
   * with the reason beside it, rather than as a failure of this request. The same key continues it.
   */
  private async settled(requestId: string, username: string | undefined, step: () => Promise<OperationRecord>): Promise<InviteAnswer> {
    try {
      return this.answer(requestId, await step(), username);
    } catch (e) {
      const r = this.operationFor(requestId);
      if (!r) throw e;
      if (e instanceof UncertainRequestError || e instanceof AdminError || e instanceof NoAnswerError || e instanceof ResetRefused)
        return { ...this.answer(requestId, r, username), detail: e.message };
      throw e;
    }
  }

  /**
   * Starts the invitation for this key, or continues it: an unconfirmed create is resumed and an
   * email that is not out is asked for again. An email whose answer was lost is left alone.
   */
  start(requestId: string, email: string): Promise<InviteAnswer> {
    if (!REQUEST_ID.test(requestId)) return Promise.reject(new InviteRefused(400, "invalid_request_id", "requestId must be 8-128 letters, digits, '_' or '-'"));
    let address: string;
    try {
      address = invitee("member", email).email;
    } catch (e) {
      return Promise.reject(new InviteRefused(400, "invalid_email", e instanceof Error ? e.message : String(e)));
    }
    return this.serial(async () => {
      const records = this.journal.list(); // refuses the whole request if any record is not ours
      const earlier = this.operationFor(requestId);
      if (earlier) return this.continue(requestId, address, earlier);
      const since = this.now() - DAY_MS;
      const recent = records.filter((r) => r.kind === "invite" && Date.parse(r.started) > since).length;
      if (recent >= this.dailyLimit) throw new InviteRefused(429, "daily_limit", `${recent} invitations were started in the last 24 hours; the limit is ${this.dailyLimit}`);
      const username = await this.freeUsername(address);
      return this.settled(requestId, username, () => invite(this.kc, this.journal, this.def, username, address, { started: (r) => this.remember(requestId, r.id) }));
    });
  }

  private async freeUsername(email: string): Promise<string> {
    for (const candidate of usernameCandidates(email)) {
      if (this.journal.pendingFor(this.kc.baseUrl, this.realm, { username: candidate }).length > 0) continue;
      if (await findMember(this.kc, this.realm, candidate)) continue;
      return candidate;
    }
    throw new InviteRefused(409, "no_username", `every username derived from the address is taken`);
  }

  private async continue(requestId: string, email: string, r: OperationRecord): Promise<InviteAnswer> {
    if (fingerprint(r.id, email) !== r.emailFingerprint) throw new InviteRefused(409, "key_reused", `request ${requestId} was started with another address; nothing was done`);
    if (r.phase === "create") {
      const username = usernameCandidates(email).find((u) => fingerprint(r.id, u) === r.usernameFingerprint);
      if (!username) return this.answer(requestId, r);
      return this.settled(requestId, username, () => resume(this.kc, this.journal, r.id, { realm: this.realm, username, email }));
    }
    if (stateOf(r).state === "unsent") return this.settled(requestId, undefined, () => resend(this.kc, this.journal, r.id, { realm: this.realm }));
    return this.answer(requestId, r);
  }

  /** Asks for one more email for the invitation with this key; a link already out keeps working. */
  resend(requestId: string): Promise<InviteAnswer> {
    return this.serial(async () => {
      this.journal.list();
      const r = this.operationFor(requestId);
      if (!r) throw new InviteRefused(404, "not_found", `no invitation has request id ${requestId}`);
      return this.settled(requestId, undefined, () => resend(this.kc, this.journal, r.id, { realm: this.realm }));
    });
  }

  /** The invitation with this key, from its record; asks Keycloak nothing. */
  status(requestId: string): Promise<InviteAnswer> {
    return this.serial(async () => {
      const r = this.operationFor(requestId);
      if (!r) throw new InviteRefused(404, "not_found", `no invitation has request id ${requestId}`);
      return this.answer(requestId, r);
    });
  }
}

/** The secret's hash, for a comparison that takes as long whatever the caller sent. */
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new InviteRefused(413, "too_large", `the body is over ${MAX_BODY_BYTES} bytes`));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const send = (res: ServerResponse, status: number, value: unknown): void =>
  void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));

/**
 * The HTTP face of the service:
 *
 *   POST /invites                    { requestId, email }  start or continue
 *   POST /invites/{requestId}/resend                       one more email
 *   GET  /invites/{requestId}                              where it stands
 *   GET  /livez                                            no dependency, no secret
 *   GET  /readyz                                           200 or 503, no secret
 *
 * Every other route needs `Authorization: Bearer <secret>`.
 */
export function inviteServer(service: InviteService, secret: string): Server {
  if (secret.length < MIN_SECRET_LENGTH) throw new Error(`the invitation secret must be at least ${MIN_SECRET_LENGTH} characters`);
  const expected = digest(secret);
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://invites");
    try {
      if (req.method === "GET" && url.pathname === "/livez") return send(res, 200, { ok: true });
      if (req.method === "GET" && url.pathname === "/readyz") {
        const ready = await service.ready();
        return send(res, ready ? 200 : 503, { ready });
      }
      const auth = req.headers.authorization ?? "";
      const given = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
      if (!timingSafeEqual(digest(given), expected)) return send(res, 401, { error: "unauthorized" });
      if (req.method === "POST" && url.pathname === "/invites") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(await readBody(req));
        } catch (e) {
          if (e instanceof InviteRefused) throw e;
          throw new InviteRefused(400, "invalid_json", "the body is not JSON");
        }
        const { requestId, email } = (parsed ?? {}) as { requestId?: unknown; email?: unknown };
        if (typeof requestId !== "string" || typeof email !== "string") throw new InviteRefused(400, "invalid_body", "give requestId and email as strings");
        return send(res, 200, await service.start(requestId, email));
      }
      const m = url.pathname.match(/^\/invites\/([^/]+)(\/resend)?$/);
      if (m && req.method === (m[2] ? "POST" : "GET")) {
        const id = decodeURIComponent(m[1]!);
        return send(res, 200, m[2] ? await service.resend(id) : await service.status(id));
      }
      return send(res, 404, { error: "not_found" });
    } catch (e) {
      if (e instanceof InviteRefused) return send(res, e.status, { error: e.code, detail: e.message });
      if (e instanceof ResetRefused) return send(res, 409, { error: "refused", detail: e.message });
      if (e instanceof LockedError) return send(res, 409, { error: "busy", detail: e.message });
      if (e instanceof NoAnswerError || e instanceof AdminError) return send(res, 502, { error: "identity_provider", detail: e.message });
      if (e instanceof JournalError) return send(res, 500, { error: "journal", detail: e.message });
      console.error(e);
      return send(res, 500, { error: "internal" });
    }
  });
}
