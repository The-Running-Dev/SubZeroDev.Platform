/**
 * Admission, the queue and the workers (`design/ai-authoring/10-design.md`, "Keeping checks away
 * from play"). A candidate that runs out of time or memory is refused; a full queue, a long wait, or
 * a second check by the same member answers busy, which is retryable and is not a failed check.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { CheckReport } from "./run.js";

export interface CheckLimits {
  readonly workers: number;
  readonly queueLength: number;
  readonly queueWaitMs: number;
  readonly timeLimitMs: number;
  readonly memoryLimitMb: number;
  readonly trialMoves: number;
}

export const DEFAULT_CHECK_LIMITS: CheckLimits = {
  workers: 1,
  queueLength: 8,
  queueWaitMs: 120_000,
  timeLimitMs: 60_000,
  memoryLimitMb: 2048,
  trialMoves: 20,
};

export type CheckOutcome =
  | { readonly kind: "report"; readonly report: CheckReport }
  | { readonly kind: "refused"; readonly reason: "time_limit" | "worker_failed" }
  | { readonly kind: "busy" }
  | { readonly kind: "cancelled" };

export interface CheckPool {
  check(admissionKey: string, pack: unknown, signal?: AbortSignal): Promise<CheckOutcome>;
}

const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));
// Resolved from here, so a worker starts whatever directory the process was started in.
const TYPESCRIPT_LOADER = new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href;

export function createCheckPool(limits: CheckLimits): CheckPool {
  const admitted = new Set<string>();
  const waiting: Array<() => void> = [];
  let running = 0;

  /** Resolves true with a worker slot held, or false if the caller gave up or waited too long. */
  function slot(signal: AbortSignal | undefined): Promise<boolean> {
    if (running < limits.workers) {
      running += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const leave = (): void => {
        const at = waiting.indexOf(enter);
        if (at >= 0) waiting.splice(at, 1);
        settle(false);
      };
      const enter = (): void => settle(true);
      const timer = setTimeout(leave, limits.queueWaitMs);
      const settle = (held: boolean): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", leave);
        resolve(held);
      };
      signal?.addEventListener("abort", leave, { once: true });
      waiting.push(enter);
    });
  }

  /** The slot passes to the next in line, or is freed. */
  function release(): void {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  }

  function run(pack: unknown, signal: AbortSignal | undefined): Promise<CheckOutcome> {
    return new Promise((resolve) => {
      const child = fork(WORKER, [], {
        execArgv: ["--import", TYPESCRIPT_LOADER, `--max-old-space-size=${limits.memoryLimitMb}`],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      let outcome: CheckOutcome = { kind: "refused", reason: "worker_failed" };
      const stop = (with_: CheckOutcome): void => {
        outcome = with_;
        child.kill("SIGKILL");
      };
      const cancel = (): void => stop({ kind: "cancelled" });
      const timer = setTimeout(() => stop({ kind: "refused", reason: "time_limit" }), limits.timeLimitMs);
      signal?.addEventListener("abort", cancel, { once: true });
      child.once("message", (report) => {
        outcome = { kind: "report", report: report as CheckReport };
      });
      // The slot is held until the process is gone, so a killed worker's memory is back first.
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve(outcome);
      };
      child.once("exit", done);
      child.once("error", done);
      child.send({ pack, trialMoves: limits.trialMoves });
    });
  }

  return {
    async check(admissionKey, pack, signal) {
      if (signal?.aborted === true) return { kind: "cancelled" };
      if (admitted.has(admissionKey) || (running >= limits.workers && waiting.length >= limits.queueLength)) {
        return { kind: "busy" };
      }
      admitted.add(admissionKey);
      try {
        if (!(await slot(signal))) return { kind: signal !== undefined && signal.aborted ? "cancelled" : "busy" };
        try {
          // Given up between taking the slot and here: no listener would hear it now.
          if (signal !== undefined && signal.aborted) return { kind: "cancelled" };
          return await run(pack, signal);
        } finally {
          release();
        }
      } finally {
        admitted.delete(admissionKey);
      }
    },
  };
}
