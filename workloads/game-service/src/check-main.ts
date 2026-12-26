/** The check workload's process entry point: the same image as game-service, run as this file. */
import { createCheckPool, DEFAULT_CHECK_LIMITS } from "./check/pool.js";
import type { CheckLimits } from "./check/pool.js";
import { createCheckServer } from "./check/server.js";

const VARIABLES: Readonly<Record<keyof CheckLimits, string>> = {
  workers: "GAME_CHECK_WORKERS",
  queueLength: "GAME_CHECK_QUEUE_LENGTH",
  queueWaitMs: "GAME_CHECK_QUEUE_WAIT_MS",
  timeLimitMs: "GAME_CHECK_TIME_LIMIT_MS",
  memoryLimitMb: "GAME_CHECK_MEMORY_LIMIT_MB",
  trialMoves: "GAME_CHECK_TRIAL_MOVES",
};

function positive(variable: string, fallback: number): number {
  const raw = process.env[variable]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const value = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
  if (!Number.isSafeInteger(value) || value < 1) {
    process.stderr.write(`${JSON.stringify({ code: "ConfigurationInvalid", setting: variable })}\n`);
    process.exit(1);
  }
  return value;
}

const limits = Object.fromEntries(
  (Object.keys(VARIABLES) as Array<keyof CheckLimits>).map((name) => [name, positive(VARIABLES[name], DEFAULT_CHECK_LIMITS[name])]),
) as unknown as CheckLimits;

const server = createCheckServer(createCheckPool(limits));
const host = process.env["GAME_CHECK_HOST"] ?? "127.0.0.1";
server.listen(positive("GAME_CHECK_PORT", 8081), host, () => {
  process.stdout.write(`${JSON.stringify({ listening: server.address() })}\n`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => process.exit(0));
}
