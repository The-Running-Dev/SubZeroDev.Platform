/**
 * The spawners' handling of a port that another process takes between `freePort` and the child's bind.
 * The real edge and the real Adventures are spawned at a port this file holds open, so each failure is
 * the child's own.
 *
 * Needs what the other proofs need: a built edge, a prepared Adventures and PostgreSQL.
 */
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { startAdventures } from "./support/adventures.js";
import type { AdventuresConfiguration } from "./support/adventures.js";
import { startEdge } from "./support/edge.js";
import { freePort } from "./support/free-port.js";
import { startTestOidcIssuer } from "./support/issuer.js";
import type { TestOidcIssuer } from "./support/issuer.js";
import { PORT_ATTEMPTS } from "./support/port-retry.js";

vi.mock("./support/free-port.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./support/free-port.js")>();
  return { freePort: vi.fn(real.freePort) };
});

/** The edge's liveness does not depend on its workload, so nothing needs to listen here. */
const NO_WORKLOAD = "http://127.0.0.1:1";

let issuer: TestOidcIssuer;
let edgeOccupier: Server;
let adventuresOccupier: Server;

/** Holds a port on `host`, dropping each connection so a readiness probe sent there fails at once. */
async function occupy(host: string): Promise<Server> {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return server;
}

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

function configuration(): AdventuresConfiguration {
  return {
    apiUrl: "http://127.0.0.1:1",
    siteUrl: "http://site.test:5173",
    previewOrigins: [],
    oidcIssuer: issuer.issuer,
    caCertificatePath: issuer.caCertificatePath,
  };
}

beforeAll(async () => {
  issuer = await startTestOidcIssuer();
  // Each on the address its child binds, which is what makes the bind fail on every platform.
  edgeOccupier = await occupy("127.0.0.1");
  adventuresOccupier = await occupy("0.0.0.0");
});

afterAll(async () => {
  for (const server of [edgeOccupier, adventuresOccupier]) {
    await new Promise((resolve) => server?.close(resolve));
  }
  await issuer?.close();
});

beforeEach(() => {
  vi.mocked(freePort).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a port taken before the child binds it", () => {
  it("startEdge starts on a new port", async () => {
    vi.mocked(freePort).mockResolvedValueOnce(portOf(edgeOccupier));

    const edge = await startEdge(NO_WORKLOAD);
    try {
      expect(freePort).toHaveBeenCalledTimes(2);
      expect((await fetch(`${edge.baseAddress}/health/live`)).status).toBe(200);
    } finally {
      await edge.stop();
    }
  });

  it("startAdventures starts on a new port", async () => {
    vi.mocked(freePort).mockResolvedValueOnce(portOf(adventuresOccupier));

    const adventures = await startAdventures(configuration());
    try {
      expect(freePort).toHaveBeenCalledTimes(2);
      expect((await fetch(`${adventures.baseAddress}/api/me`)).status).toBe(200);
    } finally {
      await adventures.stop();
    }
  }, 180_000);

  it("gives up after a bounded number of attempts", async () => {
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt += 1) {
      vi.mocked(freePort).mockResolvedValueOnce(portOf(edgeOccupier));
    }

    await expect(startEdge(NO_WORKLOAD)).rejects.toThrow("address already in use");
    expect(freePort).toHaveBeenCalledTimes(PORT_ATTEMPTS);
  });
});

describe("any other startup failure is not retried", () => {
  it("startEdge, with no edge to run", async () => {
    vi.stubEnv("GAME_EDGE_DLL", join(tmpdir(), "no-such-game-edge", "edge.dll"));

    await expect(startEdge(NO_WORKLOAD)).rejects.toThrow("before it was ready");
    expect(freePort).toHaveBeenCalledTimes(1);
  });

  it("startAdventures, with a setting Adventures refuses", async () => {
    vi.stubEnv("SESSION_CACHE_LIMIT", "0");

    await expect(startAdventures(configuration())).rejects.toThrow("SESSION_CACHE_LIMIT");
    expect(freePort).toHaveBeenCalledTimes(1);
  }, 180_000);
});
