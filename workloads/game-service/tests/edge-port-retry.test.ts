/**
 * The edge spawners' handling of a port that another process takes between `freePort` and the edge's
 * bind. The real edge is spawned at a port this file holds open, so the failure is Kestrel's own.
 *
 * The edge must be built first, and PostgreSQL must be reachable, as for `s3-edge.test.ts`.
 */
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_CONNECTION_STRING, createTestSchema } from "./support/database.js";
import type { TestSchema } from "./support/database.js";
import { freePort } from "./support/free-port.js";
import { spawnTerminateEdge } from "./support/hosted-edge-terminate.js";
import { spawnHostedEdge } from "./support/hosted-edge.js";
import { PORT_ATTEMPTS } from "./support/port-retry.js";

vi.mock("./support/free-port.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./support/free-port.js")>();
  return { freePort: vi.fn(real.freePort) };
});

let schema: TestSchema;
let occupier: Server;
let takenPort: number;

beforeAll(async () => {
  schema = await createTestSchema();
  // Drops each connection, so a liveness probe sent here fails at once instead of hanging.
  occupier = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => occupier.listen(0, "127.0.0.1", resolve));
  takenPort = (occupier.address() as AddressInfo).port;
}, 90_000);

afterAll(async () => {
  await new Promise((resolve) => occupier.close(resolve));
  await schema?.drop();
});

beforeEach(() => {
  vi.mocked(freePort).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const durable = () => ({ connectionString: TEST_CONNECTION_STRING, schema: schema.schema });

describe("an edge port taken before the edge binds it", () => {
  it("spawnHostedEdge starts on a new port", async () => {
    vi.mocked(freePort).mockResolvedValueOnce(takenPort);

    const edge = await spawnHostedEdge();
    try {
      expect(freePort).toHaveBeenCalledTimes(2);
      expect((await fetch(`${edge.target.baseAddress}/health/live`)).status).toBe(200);
    } finally {
      edge.forceKill();
    }
  }, 90_000);

  it("spawnTerminateEdge starts on a new port", async () => {
    vi.mocked(freePort).mockResolvedValueOnce(takenPort);

    const edge = await spawnTerminateEdge(durable());
    try {
      expect(freePort).toHaveBeenCalledTimes(2);
      expect((await fetch(`${edge.baseAddress}/health/live`)).status).toBe(200);
    } finally {
      await edge.stop();
    }
  }, 90_000);

  it("gives up after a bounded number of attempts", async () => {
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt += 1) {
      vi.mocked(freePort).mockResolvedValueOnce(takenPort);
    }

    await expect(spawnHostedEdge()).rejects.toThrow("address already in use");
    expect(freePort).toHaveBeenCalledTimes(PORT_ATTEMPTS);
  }, 90_000);
});

describe("any other startup failure is not retried", () => {
  it("spawnHostedEdge, with no edge to run", async () => {
    vi.stubEnv("GAME_EDGE_DLL", join(tmpdir(), "no-such-game-edge.dll"));

    await expect(spawnHostedEdge()).rejects.toThrow("edge process is gone before it became live");
    expect(freePort).toHaveBeenCalledTimes(1);
  }, 90_000);

  it("spawnTerminateEdge, with a setting the edge refuses", async () => {
    const overrides = { GameEdge__Handoff__SigningKeyPath: "/nonexistent/handoff.pem" };

    await expect(spawnTerminateEdge(durable(), undefined, overrides)).rejects.toThrow(
      "GameEdge:Handoff:SigningKeyPath",
    );
    expect(freePort).toHaveBeenCalledTimes(1);
  }, 90_000);
});
