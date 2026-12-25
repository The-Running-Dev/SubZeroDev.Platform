/**
 * The member listings (G5, `design/10-design.md`, "The catalogue, search and usage"): pure over the
 * viewer's eligible live packs and the stored visibility rows.
 */
import type { Catalogue, LivePackVersion, OwnerKey, PackListing, VisibilityRows } from "./types.js";

/** A case-insensitive substring of the title alone (invariant 184). */
function matches(title: string, query: string | undefined): boolean {
  return query === undefined || title.toLowerCase().includes(query.toLowerCase());
}

export function catalogue(rows: VisibilityRows, eligible: (viewer: OwnerKey) => readonly LivePackVersion[]): Catalogue {
  const audiences = new Map(rows.audiences.map((audience) => [audience.packId, audience]));
  const pinned = new Set(rows.pins.map((pin) => pin.packId));
  const deprecated = new Set(rows.labels.filter((label) => label.deprecated).map((label) => JSON.stringify([label.packId, label.version])));
  return {
    // What the viewer is eligible for (invariant 183); an unlisted pack is in no account's listing,
    // its publisher's included (invariant 182).
    packs(viewer, query) {
      const listed: PackListing[] = [];
      for (const entry of eligible(viewer)) {
        const visibility = audiences.get(entry.packId)?.visibility;
        if (visibility === undefined || visibility.kind === "unlisted") continue;
        if (!matches(entry.packId, query)) continue;
        listed.push({
          packId: entry.packId,
          title: entry.packId,
          currentVersion: entry.version,
          pinned: pinned.has(entry.packId),
          deprecated: deprecated.has(JSON.stringify([entry.packId, entry.version])),
          visibility: visibility.kind,
        });
      }
      return listed.sort((a, b) => (a.packId < b.packId ? -1 : a.packId > b.packId ? 1 : 0));
    },
  };
}
