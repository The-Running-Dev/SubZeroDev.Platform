/**
 * What both catalogue stores share for G5: how a sharing code is drawn, and the order visibility rows
 * are answered in. It imports no engine value, as `store.ts` must not (`tests/dependency-direction`).
 */
import { randomBytes } from "node:crypto";

import type { OwnerKey, SharingCode, VisibilityRows } from "./types.js";

/** `share_` and 16 cryptographically random bytes in lowercase hex (invariant 196). */
export function newSharingCode(): SharingCode {
  return `share_${randomBytes(16).toString("hex")}`;
}

/** How often a store draws another code when one is already another account's. */
export const SHARING_CODE_ATTEMPTS = 5;

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The order both stores answer `loadVisibility` in, so their results compare equal. */
export function sortedVisibility(rows: VisibilityRows): VisibilityRows {
  const account = (a: OwnerKey, b: OwnerKey): number => byString(a.issuer, b.issuer) || byString(a.subject, b.subject);
  return {
    audiences: rows.audiences
      .map((a) => (a.visibility.kind === "shared" ? { ...a, visibility: { kind: "shared" as const, named: [...a.visibility.named].sort(account) } } : a))
      .sort((a, b) => byString(a.packId, b.packId)),
    pins: [...rows.pins].sort((a, b) => byString(a.packId, b.packId)),
    labels: [...rows.labels].sort((a, b) => byString(a.packId, b.packId) || byString(a.version, b.version)),
    classPointers: [...rows.classPointers].sort((a, b) => byString(a.classId, b.classId) || byString(a.campaignId, b.campaignId)),
  };
}
