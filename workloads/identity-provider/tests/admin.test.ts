/**
 * The admin client against a Keycloak that misbehaves, on a local stand-in server; no Keycloak
 * needed. It waits out a Keycloak that is still bootstrapping: the readiness check can report UP
 * before the bootstrap admin exists, and the token endpoint then answers 503 "Bootstrap in progress"
 * (seen in CI). Every request has a deadline (S15.1); a read is retried through a brief overload
 * (S15.2); a change is sent once, whatever happens to its answer (S15.3).
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { IncomingMessage, ServerResponse } from "node:http";
import { AdminError, KeycloakAdmin, NoAnswerError, RETRY_CAP_MS, UncertainRequestError, retryDelay } from "../src/admin.ts";

let close: (() => void) | undefined;
afterEach(() => close?.());

/** A token endpoint answering each status in turn, then 200; `/admin/...` answers `[]`. */
async function standIn(statuses: number[]): Promise<{ base: string; tokenCalls: () => number }> {
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/admin/")) return void res.writeHead(200, { "content-type": "application/json" }).end("[]");
    const status = statuses[calls++] ?? 200;
    if (status === 200) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "t" }));
    res.writeHead(status, { "retry-after": "1" }).end(status === 503 ? "Bootstrap in progress. Retry in 1 seconds." : "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () => {
    server.close();
    server.closeAllConnections();
  };
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokenCalls: () => calls };
}

describe("admin token while Keycloak bootstraps", () => {
  it("retries a 503 until the token is issued", async () => {
    const s = await standIn([503, 503]);
    const kc = new KeycloakAdmin({ baseUrl: s.base, username: "u", password: "p" });
    expect(await kc.get("/realms")).toEqual([]);
    expect(s.tokenCalls()).toBe(3);
  });

  it("does not retry any other failure", async () => {
    const s = await standIn([401]);
    const kc = new KeycloakAdmin({ baseUrl: s.base, username: "u", password: "p" });
    await expect(kc.get("/realms")).rejects.toThrow(AdminError);
    expect(s.tokenCalls()).toBe(1);
  });

  it("gives up on a 503 once the wait has passed", async () => {
    const s = await standIn([503, 503, 503, 503, 503]);
    const kc = new KeycloakAdmin({ baseUrl: s.base, username: "u", password: "p", bootstrapWaitMs: 500 });
    await expect(kc.get("/realms")).rejects.toThrow(/answered 503/);
    expect(s.tokenCalls()).toBe(2);
  });
});

/** What the stand-in does with one request: answer it, close the connection, or never answer. */
type Reply = { status: number; headers?: Record<string, string>; body?: string } | "drop" | "hang";

/**
 * A Keycloak that answers the token request with `token` replies, then a token, and each admin
 * request with the next of `admin`, then `[]`. Every admin request is counted as `METHOD /path`.
 */
async function scripted(script: { token?: Reply[]; admin?: Reply[] }): Promise<{ base: string; hits: string[] }> {
  const token = [...(script.token ?? [])];
  const admin = [...(script.admin ?? [])];
  const hits: string[] = [];
  const play = (reply: Reply, res: ServerResponse, req: IncomingMessage): void => {
    if (reply === "hang") return;
    if (reply === "drop") return void req.socket.destroy();
    res.writeHead(reply.status, reply.headers ?? {}).end(reply.body ?? "");
  };
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.startsWith("/admin/")) {
      hits.push(`${req.method} ${req.url.slice("/admin".length)}`);
      return play(admin.shift() ?? { status: 200, headers: { "content-type": "application/json" }, body: "[]" }, res, req);
    }
    play(token.shift() ?? { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ access_token: "t" }) }, res, req);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () => {
    server.close();
    server.closeAllConnections();
  };
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

const DEADLINE = 300;
const client = (base: string, extra: Partial<ConstructorParameters<typeof KeycloakAdmin>[0]> = {}): KeycloakAdmin =>
  new KeycloakAdmin({ baseUrl: base, username: "u", password: "p", requestTimeoutMs: DEADLINE, retryBaseMs: 5, ...extra });

/** Runs `work` and answers what it threw and how long it took. */
async function timed(work: () => Promise<unknown>): Promise<{ error: unknown; ms: number }> {
  const started = Date.now();
  const error = await work().then(
    () => undefined,
    (e: unknown) => e,
  );
  return { error, ms: Date.now() - started };
}

describe("S15.1: every request has a deadline", () => {
  it("fails the token request with no answer, and sends no admin call", async () => {
    const s = await scripted({ token: ["hang"] });
    const { error, ms } = await timed(() => client(s.base).get("/realms"));
    expect(error).toBeInstanceOf(NoAnswerError);
    expect(ms).toBeGreaterThanOrEqual(DEADLINE - 50);
    expect(ms).toBeLessThan(DEADLINE + 1000);
    expect(s.hits).toEqual([]);
  });

  it("fails a read that gets no answer as a failed read, without retrying it", async () => {
    const s = await scripted({ admin: ["hang"] });
    const { error, ms } = await timed(() => client(s.base).get("/realms"));
    expect(error).toBeInstanceOf(NoAnswerError);
    expect(ms).toBeLessThan(DEADLINE + 1000);
    expect(s.hits).toEqual(["GET /realms"]);
  });

  for (const method of ["POST", "PUT", "DELETE"]) {
    it(`fails a ${method} that gets no answer as uncertain`, async () => {
      const s = await scripted({ admin: ["hang"] });
      const { error, ms } = await timed(() => client(s.base).call(method, "/realms/r/users/u", method === "DELETE" ? undefined : {}));
      expect(error).toBeInstanceOf(UncertainRequestError);
      expect(ms).toBeLessThan(DEADLINE + 1000);
      expect(s.hits).toEqual([`${method} /realms/r/users/u`]);
    });
  }

  it("covers the answer's body, not only its headers", async () => {
    const server = createServer((req, res) => {
      if (!req.url?.startsWith("/admin/")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "t" }));
      res.writeHead(200, { "content-type": "application/json" }).write("[");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => {
      server.close();
      server.closeAllConnections();
    };
    const { error, ms } = await timed(() => client(`http://127.0.0.1:${(server.address() as AddressInfo).port}`).get("/realms"));
    expect(error).toBeInstanceOf(NoAnswerError);
    expect(ms).toBeLessThan(DEADLINE + 1000);
  });
});

describe("S15.2: a read is retried through a brief overload", () => {
  it("retries a 503 up to the bound, then answers it", async () => {
    const busy = { status: 503, body: "busy" };
    const s = await scripted({ admin: [busy, busy, busy, busy, busy] });
    await expect(client(s.base, { readRetries: 2 }).get("/realms")).rejects.toMatchObject({ status: 503 });
    expect(s.hits).toHaveLength(3);
  });

  it("waits out a 429's Retry-After before retrying", async () => {
    const s = await scripted({ admin: [{ status: 429, headers: { "retry-after": "1" } }] });
    const { error, ms } = await timed(() => client(s.base).get("/realms"));
    expect(error).toBeUndefined();
    expect(ms).toBeGreaterThanOrEqual(1000);
    expect(s.hits).toHaveLength(2);
  });

  it("does not wait out a Retry-After longer than the cap, and answers it", async () => {
    const s = await scripted({ admin: [{ status: 429, headers: { "retry-after": String(RETRY_CAP_MS / 1000 + 1) } }] });
    await expect(client(s.base).get("/realms")).rejects.toMatchObject({ status: 429 });
    expect(s.hits).toHaveLength(1);
  });

  it("retries a dropped connection, and fails as a failed read once the bound is spent", async () => {
    const recovered = await scripted({ admin: ["drop", "drop"] });
    expect(await client(recovered.base, { readRetries: 2 }).get("/realms")).toEqual([]);
    expect(recovered.hits).toHaveLength(3);
    close?.();

    const gone = await scripted({ admin: ["drop", "drop", "drop", "drop"] });
    await expect(client(gone.base, { readRetries: 2 }).get("/realms")).rejects.toThrow(NoAnswerError);
    expect(gone.hits).toHaveLength(3);
  });

  it("jitters its waits, grows them per attempt up to the cap, and adds jitter to a Retry-After", () => {
    expect(retryDelay(0, null, 500, () => 0)).toBe(0);
    expect(retryDelay(0, null, 500, () => 0.5)).toBe(250);
    expect(retryDelay(2, null, 500, () => 0.5)).toBe(1000);
    expect(retryDelay(20, null, 500, () => 0.999)).toBeLessThan(RETRY_CAP_MS);
    expect(retryDelay(0, "2", 500, () => 0)).toBe(2000);
    expect(retryDelay(0, "2", 500, () => 0.5)).toBe(2250);
    expect(retryDelay(0, new Date(Date.now() + 60_000).toUTCString(), 500)).toBeUndefined();
    const waits = new Set(Array.from({ length: 20 }, () => retryDelay(3, null, 500)));
    expect(waits.size).toBeGreaterThan(1);
  });
});

describe("S15.3: a change is sent once", () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    it(`sends a ${method} once when its connection drops, and calls it uncertain`, async () => {
      const s = await scripted({ admin: ["drop"] });
      await expect(client(s.base).call(method, "/realms/r/users/u", method === "DELETE" ? undefined : {})).rejects.toThrow(UncertainRequestError);
      expect(s.hits).toEqual([`${method} /realms/r/users/u`]);
    });

    it(`answers a ${method}'s 503 without retrying it`, async () => {
      const s = await scripted({ admin: [{ status: 503, headers: { "retry-after": "0" } }] });
      expect((await client(s.base).raw(method, "/realms/r/users/u", method === "DELETE" ? undefined : {})).status).toBe(503);
      expect(s.hits).toHaveLength(1);
    });
  }
});
