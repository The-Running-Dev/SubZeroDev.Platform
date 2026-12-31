/**
 * A minimal Keycloak admin REST client. It signs in to the master realm's `admin-cli` with the
 * operator credentials it is given, or as a realm's service account with its client credentials (the
 * invitation service), and re-authenticates before the 60 s admin token expires.
 * Nothing here is realm-specific; `realm.ts` owns what the realm should contain.
 *
 * Every request, the token request included, has a deadline that covers reading the answer, so a
 * Keycloak that accepts a connection and never answers ends the command instead of holding it. A
 * read (`GET`) is retried through a brief overload: a `503`, a `429` or a dropped connection, with
 * jittered waits that honour `Retry-After`. A change (`POST`, `PUT`, `DELETE`) is sent once and never
 * retried: Keycloak's admin API has no idempotency key, so a second send could act twice. A change
 * that times out or loses its connection fails as `UncertainRequestError`.
 */

export interface AdminConnection {
  /** Keycloak's public base URL, e.g. `http://localhost:8180` (the configured hostname). */
  baseUrl: string;
  /** The master realm's admin, signed in through `admin-cli` (the owner's CLI). */
  username?: string;
  password?: string;
  /**
   * A service account instead: the client's own realm and secret, signed in with the client-credentials
   * grant. The invitation service uses this, so it holds only what its client was granted, never the
   * master admin.
   */
  client?: { realm: string; id: string; secret: string };
  /** How long a 503 from a Keycloak still bootstrapping is retried; default 120 s. */
  bootstrapWaitMs?: number;
  /** The deadline for one request, from sending it to reading the whole answer; default 30 s. */
  requestTimeoutMs?: number;
  /** How many times a read is retried after a 503, a 429 or a dropped connection; default 3. */
  readRetries?: number;
  /** The base of the jittered wait between read retries; default 500 ms. */
  retryBaseMs?: number;
}

export const REQUEST_TIMEOUT_MS = 30_000;
export const READ_RETRIES = 3;
export const RETRY_BASE_MS = 500;
/** No wait between read retries is longer than this, Retry-After's included. */
export const RETRY_CAP_MS = 5_000;

/** Keycloak answered, with a status that is not 2xx. */
export class AdminError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;
  constructor(status: number, method: string, path: string, body: string) {
    super(`Keycloak admin ${method} ${path} answered ${status}: ${body.slice(0, 400)}`);
    this.status = status;
    this.method = method;
    this.path = path;
    this.body = body;
  }
}

/**
 * A change was sent and no complete answer came back: the deadline passed, the connection failed or
 * closed, or the body could not be read. Keycloak may or may not have carried it out, so a caller
 * must not treat it as either.
 */
export class UncertainRequestError extends Error {
  readonly method: string;
  readonly path: string;
  constructor(method: string, path: string, cause: unknown) {
    super(`Keycloak admin ${method} ${path} got no complete answer: ${describe(cause)}`, { cause });
    this.method = method;
    this.path = path;
  }
}

/**
 * A read, or the token request, got no complete answer, after any retries it is allowed. It changed
 * nothing, so the command failed and may simply be run again.
 */
export class NoAnswerError extends Error {
  readonly method: string;
  readonly path: string;
  constructor(method: string, path: string, cause: unknown) {
    super(`Keycloak admin ${method} ${path} failed with no answer: ${describe(cause)}`, { cause });
    this.method = method;
    this.path = path;
  }
}

function describe(cause: unknown): string {
  if (isTimeout(cause)) return "no answer within the request deadline";
  return cause instanceof Error ? cause.message : String(cause);
}

const isTimeout = (e: unknown): boolean => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/** Retry-After as milliseconds (seconds or an HTTP date), or undefined when absent or unreadable. */
function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * How long to wait before read retry `attempt` (0 for the first retry), or undefined when it should
 * not be retried. A Retry-After is waited out in full, plus up to `baseMs` of jitter, and one longer
 * than `RETRY_CAP_MS` stops the retries: the answer is what the caller gets. Without one the wait is
 * "full jitter", anywhere from 0 to the capped exponential step.
 */
export function retryDelay(attempt: number, retryAfter: string | null, baseMs: number, random: () => number = Math.random): number | undefined {
  const after = retryAfterMs(retryAfter);
  if (after !== undefined) return after > RETRY_CAP_MS ? undefined : after + random() * baseMs;
  return random() * Math.min(RETRY_CAP_MS, baseMs * 2 ** attempt);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class KeycloakAdmin {
  private token: { value: string; at: number } | undefined;
  private readonly connection: AdminConnection;

  constructor(connection: AdminConnection) {
    this.connection = connection;
  }

  get baseUrl(): string {
    return this.connection.baseUrl.replace(/\/+$/, "");
  }

  private get timeoutMs(): number {
    return this.connection.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /**
   * The admin token. Keycloak's readiness check can report UP while it is still creating the
   * bootstrap admin, and then answers 503 ("Bootstrap in progress"), so a 503 is retried, after its
   * Retry-After or 1 s, until `bootstrapWaitMs` has passed. Any other status fails at once, and a
   * request that gets no answer within its deadline fails as `NoAnswerError`: no admin call is sent.
   */
  private async accessToken(): Promise<string> {
    if (this.token && Date.now() - this.token.at < 30_000) return this.token.value;
    const deadline = Date.now() + (this.connection.bootstrapWaitMs ?? 120_000);
    for (;;) {
      let status: number;
      let text: string;
      let after: string | null;
      const { client } = this.connection;
      try {
        const response = await fetch(`${this.baseUrl}/realms/${encodeURIComponent(client?.realm ?? "master")}/protocol/openid-connect/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(
            client
              ? { grant_type: "client_credentials", client_id: client.id, client_secret: client.secret }
              : { grant_type: "password", client_id: "admin-cli", username: this.connection.username ?? "", password: this.connection.password ?? "" },
          ),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = response.status;
        after = response.headers.get("retry-after");
        text = await response.text();
      } catch (e) {
        throw new NoAnswerError("POST", `${client?.realm ?? "master"} token`, e);
      }
      if (status === 503 && Date.now() < deadline) {
        const ms = retryAfterMs(after);
        await sleep(Math.min(ms !== undefined && ms > 0 ? ms : 1000, 5000));
        continue;
      }
      if (status !== 200) throw new AdminError(status, "POST", `${client?.realm ?? "master"} token`, text);
      this.token = { value: (JSON.parse(text) as { access_token: string }).access_token, at: Date.now() };
      return this.token.value;
    }
  }

  /** The subject of the admin token: for a service account's client, the account's own id. */
  async subject(): Promise<string> {
    const claims = JSON.parse(Buffer.from((await this.accessToken()).split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: string };
    if (!claims.sub) throw new Error("the token names no subject");
    return claims.sub;
  }

  /** One send of an admin request, with its deadline; throws what `fetch` or the body read threw. */
  private async once(method: string, path: string, token: string, json: unknown): Promise<{ status: number; body: string; location: string | null; retryAfter: string | null }> {
    const response = await fetch(`${this.baseUrl}/admin${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(json === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return {
      status: response.status,
      body: await response.text(),
      location: response.headers.get("location"),
      retryAfter: response.headers.get("retry-after"),
    };
  }

  /**
   * Any admin call; answers the raw status, body and Location header without throwing on a status.
   * The admin token is fetched first, so a failure there means the call was never sent. A read is
   * retried after a 503, a 429 or a dropped connection, up to `readRetries` times, and answers the
   * last status once the retries are spent; one that times out or never gets an answer throws
   * `NoAnswerError`. A change is sent once; a lost or unreadable answer throws `UncertainRequestError`.
   */
  async raw(method: string, path: string, json?: unknown): Promise<{ status: number; body: string; location: string | null }> {
    const token = await this.accessToken();
    const read = method === "GET";
    const retries = read ? (this.connection.readRetries ?? READ_RETRIES) : 0;
    const base = this.connection.retryBaseMs ?? RETRY_BASE_MS;
    for (let attempt = 0; ; attempt++) {
      let wait: number | undefined;
      try {
        const r = await this.once(method, path, token, json);
        if (!read || attempt >= retries || (r.status !== 503 && r.status !== 429)) return { status: r.status, body: r.body, location: r.location };
        wait = retryDelay(attempt, r.retryAfter, base);
        if (wait === undefined) return { status: r.status, body: r.body, location: r.location };
      } catch (e) {
        if (!read) throw new UncertainRequestError(method, path, e);
        // A read that times out is not retried: the deadline is what the owner waits at most.
        if (isTimeout(e) || attempt >= retries) throw new NoAnswerError(method, path, e);
        wait = retryDelay(attempt, null, base);
      }
      await sleep(wait!);
    }
  }

  /** An admin call that must succeed (2xx). */
  async call(method: string, path: string, json?: unknown): Promise<{ body: string; location: string | null }> {
    const r = await this.raw(method, path, json);
    if (r.status < 200 || r.status >= 300) throw new AdminError(r.status, method, path, r.body);
    return r;
  }

  async get<T>(path: string): Promise<T> {
    return JSON.parse((await this.call("GET", path)).body) as T;
  }

  /** The id at the end of a 201's Location header. */
  static createdId(location: string | null): string {
    const id = location?.split("/").pop();
    if (!id) throw new Error("Keycloak created a resource without a Location header");
    return id;
  }
}
