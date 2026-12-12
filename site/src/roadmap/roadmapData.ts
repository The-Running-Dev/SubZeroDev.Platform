// The active effort's ledger, if there is one. A glob, not a static import, so
// that between efforts — when design/ holds no 30-slices.md — the build still
// succeeds and the page renders its between-efforts state. The glob matches
// only the root file: an archived ledger (design/<effort>/30-slices.md) is
// never read, so a closed effort cannot pass for the active one. Present but
// empty is not absent: the file is then read, and parseSlices rejects it.
const ledgerFiles = import.meta.glob<string>("../../../design/30-slices.md", {
  query: "?raw",
  import: "default",
  eager: true,
});
const activeLedgerRaw: string | undefined = Object.values(ledgerFiles)[0];

/**
 * The most recently archived effort's ledger, which the between-efforts state
 * links to. Hand-maintained: effort directories carry no order a glob could
 * read, and the archive convention already repoints inbound references in the
 * archiving commit — this is one of them. roadmapData.test.ts fails if the
 * path stops existing.
 */
export const lastArchivedLedger = {
  effort: "G4",
  path: "design/g4/30-slices.md",
} as const;

export type SliceStatus = "shipped" | "in-progress" | "queued";

export type Slice = {
  id: string;
  number: number;
  title: string;
  status: SliceStatus;
  pr?: { number: string; url: string };
  dependsOn: string;
};

const HEADING_RE = /^## (.+)$/gm;
const SLICE_HEADING_RE = /^(S(\d+)) — (.+)$/;
const STATUS_RE = /^\*\*Status:\*\*\s*(.+)$/m;
const DEPENDS_RE = /^Depends on:\s*(.+)$/m;
const PR_LINK_RE = /\[#(\d+)]\((https:\/\/\S+?)\)/;
const LANDED_ROW_RE = /^\|\s*\*\*(S(\d+))\*\*\s*\|\s*([^|]+?)\s*\|/gm;
const LANDED_BULLET_RE = /^- \*\*(S(\d+)) — (.+?)\*\* — shipped:/gm;
const BULLET_PR_RE = /\bvia\s+\[#(\d+)]\((https:\/\/\S+?)\)/;

/**
 * Parses an effort's 30-slices.md (the active design/30-slices.md), counting every slice once from whichever of
 * the ledger's three forms carries it: an outstanding slice's `## S<n> — `
 * heading with its `**Status:**` and `Depends on:` lines, or a retired
 * slice's row in the `## Landed` table or bullet under `## Landed` — both of
 * which are shipped and carry no dependency line. Throws rather than
 * returning an empty or partial result on any malformed input — an empty
 * roadmap, a silently-SCHEDULED slice or a slice counted twice is exactly
 * the failure mode this function exists to make impossible. See the
 * archived design/d3/40-site.md, "Derived content".
 */
export function parseSlices(raw: string): Slice[] {
  const headingMatches = [...raw.matchAll(HEADING_RE)];
  if (headingMatches.length === 0) {
    throw new Error(
      "30-slices.md: no '## ' headings found — is this the right document?",
    );
  }

  const slices: Slice[] = [];
  const formOf = new Map<string, string>();
  const add = (slice: Slice, form: string) => {
    const earlier = formOf.get(slice.id);
    if (earlier) {
      throw new Error(
        `30-slices.md: ${slice.id} appears twice — as a ${earlier} and as a ${form}`,
      );
    }
    formOf.set(slice.id, form);
    slices.push(slice);
  };

  for (let i = 0; i < headingMatches.length; i++) {
    const match = headingMatches[i];
    const contentStart = match.index + match[0].length;
    const contentEnd = headingMatches[i + 1]?.index ?? raw.length;
    const body = raw.slice(contentStart, contentEnd);

    if (match[1].trim() === "Landed") {
      for (const row of body.matchAll(LANDED_ROW_RE)) {
        add(
          {
            id: row[1],
            number: Number(row[2]),
            title: row[3],
            status: "shipped",
            dependsOn: "",
          },
          "Landed row",
        );
      }
      const bullets = [...body.matchAll(LANDED_BULLET_RE)];
      for (let j = 0; j < bullets.length; j++) {
        const bullet = bullets[j];
        const text = body.slice(
          bullet.index,
          bullets[j + 1]?.index ?? body.length,
        );
        const prMatch = BULLET_PR_RE.exec(text);
        add(
          {
            id: bullet[1],
            number: Number(bullet[2]),
            title: bullet[3],
            status: "shipped",
            pr: prMatch ? { number: prMatch[1], url: prMatch[2] } : undefined,
            dependsOn: "",
          },
          "Landed bullet",
        );
      }
      continue;
    }

    const sliceMatch = SLICE_HEADING_RE.exec(match[1]);
    if (!sliceMatch) continue;

    const [, id, numberText, title] = sliceMatch;

    const statusMatch = STATUS_RE.exec(body);
    if (!statusMatch) {
      throw new Error(`30-slices.md: ${id} has no '**Status:**' line`);
    }
    const statusText = statusMatch[1].trim();

    const dependsMatch = DEPENDS_RE.exec(body);
    if (!dependsMatch) {
      throw new Error(`30-slices.md: ${id} has no 'Depends on:' line`);
    }

    const prMatch = PR_LINK_RE.exec(statusText);

    add(
      {
        id,
        number: Number(numberText),
        title,
        status: parseStatus(id, statusText),
        pr: prMatch ? { number: prMatch[1], url: prMatch[2] } : undefined,
        dependsOn: dependsMatch[1].trim(),
      },
      "heading",
    );
  }

  if (slices.length === 0) {
    throw new Error(
      "30-slices.md: no 'S<n> — ' slice headings and no '## Landed' entries found",
    );
  }

  return slices.sort((a, b) => a.number - b.number);
}

function parseStatus(id: string, text: string): SliceStatus {
  if (text.startsWith("shipped")) return "shipped";
  if (text.startsWith("in progress")) return "in-progress";
  if (text.startsWith("queued")) return "queued";
  throw new Error(`30-slices.md: ${id} has an unrecognised status: "${text}"`);
}

/**
 * Fails the internal-consistency invariants build/Test-SliceStatusMarkers.ps1
 * also checks against the same active design/30-slices.md: exactly one
 * 'in progress' slice whenever any slice is unshipped, and every queued slice
 * ordered after every shipped one. Exported so the app, its tests, and the
 * active-ledger test can assert it without duplicating the rule.
 */
export function assertConsistent(slices: readonly Slice[]): void {
  const inProgress = slices.filter((s) => s.status === "in-progress");
  const hasQueued = slices.some((s) => s.status === "queued");

  if (inProgress.length > 1) {
    throw new Error(
      `30-slices.md: more than one slice marked 'in progress': ${inProgress.map((s) => s.id).join(", ")}`,
    );
  }
  if (inProgress.length === 0 && hasQueued) {
    throw new Error(
      "30-slices.md: no slice is marked 'in progress' while a 'queued' slice exists",
    );
  }

  let seenQueued = false;
  for (const slice of slices) {
    if (slice.status === "queued") seenQueued = true;
    if (slice.status === "shipped" && seenQueued) {
      throw new Error(
        `30-slices.md: ${slice.id} is 'shipped' but ordered after a 'queued' slice`,
      );
    }
  }
}

/**
 * The slices of the active ledger. `undefined` is "no active effort" and gives
 * an empty list; any text at all, an empty file included, is parsed and must
 * be well-formed. Exported so the between-efforts case is testable without
 * deleting the real ledger.
 */
export function loadSlices(raw: string | undefined): Slice[] {
  if (raw === undefined) return [];
  const parsed = parseSlices(raw);
  assertConsistent(parsed);
  return parsed;
}

export const slices: readonly Slice[] = loadSlices(activeLedgerRaw);

/** True while no effort is active: the root holds no 30-slices.md. */
export const betweenEfforts = slices.length === 0;

export const shippedSlices = slices.filter((s) => s.status === "shipped");
export const currentSlice = slices.find((s) => s.status === "in-progress");
export const queuedSlices = slices.filter((s) => s.status === "queued");

export const shippedCount = shippedSlices.length;
export const totalCount = slices.length;

export type NonGoal = {
  title: string;
  reason: string;
};

/**
 * The active brief's Non-goals section, hand-authored: the brief's prose is
 * not machine-parseable the way 30-slices.md's headings are, and the list is
 * closed — closing a non-goal is a brief amendment, not something a slice
 * merge changes. These are G4's (design/00-brief.md § Non-goals), titled by
 * each bullet's bold lead; whoever writes the next effort's brief replaces
 * them in the same change that adds its ledger. roadmapData.test.ts fails if
 * the titles and the active brief's bold leads differ.
 */
const briefNonGoals: readonly NonGoal[] = [
  {
    title: "An approval step before a member's pack goes live",
    reason: "Closed. Validation is the only gate.",
  },
  {
    title: "Plans, tiers and billing",
    reason:
      "Closed. Quota limits are one default plus per-account overrides. No plan or tier is defined, and the billing question stays undecided.",
  },
  {
    title: "Changing Adventures' own publishing path or its repository",
    reason:
      "Closed. The game service hosts Adventures' content; Adventures' API keeps its own catalogue.",
  },
  {
    title: "A raw-state endpoint, under any name",
    reason: "Closed, and inherited unchanged from G1–G3.",
  },
  {
    title: "Multiplayer, white-label and AI-assisted authoring",
    reason:
      "Still deferred. Community modding is no longer deferred: a member's pack may do whatever validation allows.",
  },
  {
    title: "Per-pack visibility",
    reason:
      "Closed. No private, unlisted or named-player packs. A live pack reaches everyone on the campaign it touches.",
  },
  {
    title: "A catalogue players browse or search",
    reason: "Closed by the brief.",
  },
  {
    title: "A page where members see their own usage or quota",
    reason: "Closed. A refusal still says which limit was reached.",
  },
  {
    title:
      "Members pinning, rolling back or deprecating their own pack versions",
    reason: "Closed by the brief.",
  },
];

/**
 * Between efforts there is no active brief, so no non-goal is in force;
 * showing the closed D5 brief's as current would be false.
 */
export const nonGoals: readonly NonGoal[] = betweenEfforts ? [] : briefNonGoals;
