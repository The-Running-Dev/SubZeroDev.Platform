/**
 * game-service's side of the check workload's wire (`server.ts`). Anything that is not a verdict or a
 * refusal of the candidate, an unreachable workload included, is busy: retryable, and not a failed
 * check (`design/ai-authoring/10-design.md`, "Failure modes").
 */
import type { CheckReport } from "./run.js";

export type CheckAnswer =
  | { readonly kind: "report"; readonly report: CheckReport }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "too_large" }
  | { readonly kind: "busy" };

export interface CheckClient {
  check(admissionKey: string, pack: unknown, signal: AbortSignal): Promise<CheckAnswer>;
}

/** Above the workload's longest queue wait and time limit together. */
const ANSWER_LIMIT_MS = 200_000;

export function createCheckClient(url: string | undefined): CheckClient {
  return {
    async check(admissionKey, pack, signal) {
      if (url === undefined) return { kind: "busy" };
      try {
        const response = await fetch(new URL("check", url.endsWith("/") ? url : `${url}/`), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ admissionKey, pack }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_LIMIT_MS)]),
        });
        const body = (await response.json()) as Record<string, unknown>;
        if (response.status === 200 && typeof body["passed"] === "boolean" && Array.isArray(body["findings"])) {
          return { kind: "report", report: body as unknown as CheckReport };
        }
        if (response.status === 422) return { kind: "refused", reason: String(body["reason"]) };
        if (response.status === 413) return { kind: "too_large" };
        return { kind: "busy" };
      } catch {
        return { kind: "busy" };
      }
    },
  };
}
