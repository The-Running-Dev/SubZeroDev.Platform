/**
 * The check workload's wire: `POST /check` with `{ admissionKey, pack }`, and `GET /livez`. It holds
 * no database and no key and verifies no caller; its deployment lets only game-service reach it.
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import type { CheckPool } from "./pool.js";

/** A candidate pack's size limit (`design/ai-authoring/10-design.md`, "The checks, in order"), with
 *  room for the envelope around it. */
export const CHECK_PACK_MAX_BYTES = 1_048_576;
const ENVELOPE_BYTES = 1024;

async function readBody(message: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of message) {
    total += (chunk as Buffer).byteLength;
    // Read to the end so the refusal reaches a caller that is still sending.
    if (total <= CHECK_PACK_MAX_BYTES + ENVELOPE_BYTES) chunks.push(chunk as Buffer);
  }
  return total > CHECK_PACK_MAX_BYTES + ENVELOPE_BYTES ? undefined : Buffer.concat(chunks).toString("utf8");
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function handle(pool: CheckPool, message: IncomingMessage, response: ServerResponse): Promise<void> {
  if (message.method === "GET" && message.url === "/livez") return answer(response, 200, { status: "healthy" });
  if (message.method !== "POST" || message.url !== "/check") return answer(response, 404, { code: "unknown_operation" });

  // A caller that gives up frees its place in the queue, or its worker.
  const cancelled = new AbortController();
  response.on("close", () => {
    if (!response.writableFinished) cancelled.abort();
  });
  const raw = await readBody(message);
  if (raw === undefined) return answer(response, 413, { code: "pack_too_large" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return answer(response, 400, { code: "request_malformed" });
  }
  const { admissionKey, pack } = (parsed ?? {}) as { admissionKey?: unknown; pack?: unknown };
  if (typeof admissionKey !== "string" || admissionKey.length === 0 || pack === undefined) {
    return answer(response, 400, { code: "request_malformed" });
  }

  const outcome = await pool.check(admissionKey, pack, cancelled.signal);
  switch (outcome.kind) {
    case "report":
      return answer(response, 200, outcome.report);
    case "refused":
      return answer(response, 422, { code: "check_refused", reason: outcome.reason });
    case "busy":
      return answer(response, 503, { code: "check_busy" });
    case "cancelled":
      return;
  }
}

export function createCheckServer(pool: CheckPool): Server {
  return createServer((message, response) => {
    handle(pool, message, response).catch((thrown: unknown) => {
      console.error("[check] request failed", thrown);
      if (!response.headersSent) answer(response, 500, { code: "internal_failure" });
    });
  });
}
