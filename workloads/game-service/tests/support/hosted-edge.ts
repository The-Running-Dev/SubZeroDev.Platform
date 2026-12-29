/**
 * S7.8 — spawns a real workload process and a real .NET edge process in front of it, and implements
 * `HostedTarget` addressed at the edge: `baseAddress` is the edge, but `shutdown` and `readDump`
 * still address the workload directly, on the same terms `20-contract.md`'s `HostedTarget` note
 * states — the dump is a file the workload writes, never a value read out of the edge's memory.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { startSigningProxy } from "./handoff.js";
import { spawnHostedWorkload } from "./hosted-target.js";
import { startOnFreePort } from "./port-retry.js";
import type { HostedTarget, Outcome, ShutdownError } from "../../src/types.js";

/** Exported so `compose.test.ts` can assert `compose.ts`'s `ASSUMED_FORWARD_TIMEOUT_SECONDS` still
 *  exceeds it — the one place that guessed value is checked against a real edge configuration. */
export const GAME_EDGE_FORWARD_TIMEOUT_SECONDS = 10;

export const GAME_EDGE_DEFAULT_DLL = (): string => process.env["GAME_EDGE_DLL"] ?? DEFAULT_DLL;

const DEFAULT_CONFIGURATION = process.env["GAME_EDGE_CONFIGURATION"] ?? "Debug";
const DEFAULT_DLL = fileURLToPath(
  new URL(
    `../../../game-edge/SubZeroDev.Platform.GameEdge/bin/${DEFAULT_CONFIGURATION}/net10.0/`
      + "SubZeroDev.Platform.GameEdge.dll",
    import.meta.url,
  ),
);

/** How the edge process ended, as Node's `exit` event reports it. */
export interface EdgeExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface SpawnedHostedEdge {
  readonly target: HostedTarget;
  /** Resolves once the edge process has actually exited — not merely stopped listening. The edge
   *  closes its listener first and only then disposes its OpenTelemetry providers, which is when
   *  their batched spans are exported, so a refused connection is not evidence the flush is done.
   *  Rejects if the process is still running after `timeoutMs`. */
  waitForExit(timeoutMs: number): Promise<EdgeExit>;
  /** Only for a test that needs to abandon both processes without a clean shutdown. */
  forceKill(): void;
}

/** Keeps the last `TAIL_LIMIT` characters of a child's output. Bounded because the edge writes
 *  every log line to its own stdout and the whole point of reading it is to keep the pipe drained,
 *  not to hold the transcript. */
const TAIL_LIMIT = 16_384;

export function appendTail(existing: string, chunk: string): string {
  const combined = existing + chunk;
  return combined.length > TAIL_LIMIT ? combined.slice(combined.length - TAIL_LIMIT) : combined;
}

/** Polls until the edge answers liveness, giving up early when the child is already gone — a child
 *  that exited immediately (a missing dll, a rejected setting) is never going to answer, and waiting
 *  the full budget for it reports a timeout in place of the real cause. */
export async function waitForLive(
  baseAddress: string,
  timeoutMs: number,
  deadChild: () => string | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const dead = deadChild();
    if (dead !== null) throw new Error(`edge process is gone before it became live: ${dead}`);

    try {
      const response = await fetch(`${baseAddress}/health/live`);
      if (response.status === 200) return;
      lastError = new Error(`/health/live returned ${response.status}`);
    } catch (thrown) {
      lastError = thrown;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`edge did not become live within ${timeoutMs}ms: ${String(lastError)}`);
}

interface LiveEdge {
  readonly child: ChildProcessWithoutNullStreams;
  readonly baseAddress: string;
  readonly exited: Promise<EdgeExit>;
  hasExited(): boolean;
}

/** One attempt at an edge on `port`: resolves once it answers liveness, and rejects with its output
 *  only after the process is gone. */
async function startEdge(port: number, workloadBaseAddress: string, otlpEndpoint?: string): Promise<LiveEdge> {
  const dllPath = process.env["GAME_EDGE_DLL"] ?? DEFAULT_DLL;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ASPNETCORE_URLS: `http://127.0.0.1:${port}`,
    ASPNETCORE_ENVIRONMENT: "Production",
    GameEdge__WorkloadBaseAddress: workloadBaseAddress,
    // Pass-through: the edge authenticates nothing and signs nothing, so the caller's signing proxy is
    // what puts an assertion on the forwarded request. The Terminate composition is
    // `hosted-edge-terminate.ts`.
    GameEdge__CredentialMode: "PassThrough",
    GameEdge__ForwardTimeout: `00:00:${String(GAME_EDGE_FORWARD_TIMEOUT_SECONDS).padStart(2, "0")}`,
    GameEdge__ReadinessTimeout: "00:00:05",
    // Many requests from one address are the point of these tests (trace sampling needs well over the
    // default budget), not abuse; a limit that cannot fire stands for "limiting disabled" (S10.4).
    GameEdge__AbuseLimits__PermitCount: "2147483647",
    GameEdge__AbuseLimits__Window: "00:01:00",
    // Read by `AddPlatformObservability` (`PlatformObservabilityExtensions.ResolveIdentity`) when
    // there is no `PlatformOptions` singleton already registered ahead of it — the same section
    // `AddPlatformWebHost` itself reads.
    ...(otlpEndpoint ? { Platform__Telemetry__OtlpEndpoint: otlpEndpoint } : {}),
  };

  // The content root ASP.NET resolves appsettings.json against defaults to the process's working
  // directory, not the assembly's — `dotnet <dll>` alone leaves it wherever the caller happens to
  // be running from.
  const child: ChildProcessWithoutNullStreams = spawn("dotnet", [dllPath], {
    cwd: dirname(dllPath),
    env,
  });

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = appendTail(stderr, chunk.toString("utf8"));
  });

  // Read, not ignored. The edge writes its whole log — startup, every request, every outbound call —
  // to stdout, roughly 70 KB for this fixture's ten steps, and an unread pipe stops draining at the
  // operating system's 64 KB buffer: the child then blocks inside its own logger. Reading it also
  // puts the edge's own account of a failed startup into the error below, where stderr is empty.
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = appendTail(stdout, chunk.toString("utf8"));
  });

  let hasExited = false;
  const exited = new Promise<EdgeExit>((resolve) => {
    child.once("exit", (code, signal) => {
      hasExited = true;
      resolve({ code, signal });
    });
  });

  // Without a listener Node escalates a spawn failure — `dotnet` not on PATH is the likely one — to
  // an uncaught exception, which takes the whole test worker down instead of failing this call.
  let spawnError: string | null = null;
  child.once("error", (thrown: Error) => {
    spawnError = thrown.message;
    hasExited = true;
  });

  // `exit` can arrive with output still unread in the pipes; `close` cannot.
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });

  const baseAddress = `http://127.0.0.1:${port}`;

  const deadChild = (): string | null => {
    if (spawnError !== null) return `could not spawn 'dotnet ${dllPath}': ${spawnError}`;
    if (hasExited) return `edge exited with code ${String(child.exitCode)}`;
    return null;
  };

  try {
    await waitForLive(baseAddress, 30_000, deadChild);
  } catch (thrown) {
    if (!hasExited) child.kill("SIGKILL");
    await closed;
    throw new Error(
      `${thrown instanceof Error ? thrown.message : String(thrown)}`
        + `; edge stderr:\n${stderr}\nedge stdout (last ${TAIL_LIMIT} chars):\n${stdout}`,
    );
  }

  return { child, baseAddress, exited, hasExited: () => hasExited };
}

/** Spawns the edge as a genuine child process — `dotnet <built dll>` over a real bound socket, in
 *  front of a genuinely separate workload process `spawnHostedWorkload` also spawns. `otlpEndpoint`,
 *  when given, points both processes at the same collector — S8's own hook; every other caller
 *  omits it and gets today's no-telemetry behaviour on both sides unchanged. */
export async function spawnHostedEdge(otlpEndpoint?: string): Promise<SpawnedHostedEdge> {
  const workload = await spawnHostedWorkload(otlpEndpoint);
  // Pass-through signs nothing; the proxy stands where the Terminate-mode signer sits, so the
  // workload's verifier sees an assertion on every forwarded request.
  const signer = await startSigningProxy(workload.target.baseAddress);

  let edge: LiveEdge;
  try {
    edge = await startOnFreePort((port) => startEdge(port, signer.baseAddress, otlpEndpoint));
  } catch (thrown) {
    await workload.forceKill();
    await signer.close();
    throw thrown;
  }
  const { child, baseAddress, exited, hasExited } = edge;

  const target: HostedTarget = {
    baseAddress,
    // Requests addressed at the edge carry no assertion of their own — the edge drops a caller's —
    // so this exists for the `HostedTarget` shape and is never what reaches the workload.
    assertionFor: workload.target.assertionFor,

    async shutdown(): Promise<Outcome<void, ShutdownError>> {
      // The dump comes from the workload; the edge itself has nothing to flush, so it is
      // terminated once the workload's own graceful shutdown (which writes the dump) completes.
      const result = await workload.target.shutdown();
      if (!hasExited()) {
        child.kill("SIGTERM");
      }
      await signer.close();
      return result;
    },

    async readDump() {
      return workload.target.readDump();
    },
  };

  return {
    target,
    async waitForExit(timeoutMs: number): Promise<EdgeExit> {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`edge did not exit within ${timeoutMs}ms`)), timeoutMs);
      });
      try {
        return await Promise.race([exited, timedOut]);
      } finally {
        clearTimeout(timer);
      }
    },
    forceKill(): void {
      if (!hasExited()) child.kill("SIGKILL");
      void workload.forceKill();
      void signer.close();
    },
  };
}
