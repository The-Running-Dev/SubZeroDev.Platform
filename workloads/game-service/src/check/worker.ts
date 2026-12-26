/**
 * One candidate, one process (`design/ai-authoring/10-design.md`, "Keeping checks away from play").
 * Forked by `pool.ts` with its memory ceiling: reads one job from the parent, answers it and exits,
 * so nothing a candidate does to the process outlives it.
 */
import { checkPack } from "./run.js";

process.once("message", (job: { readonly pack: unknown; readonly trialMoves: number }) => {
  const report = checkPack(job.pack, job.trialMoves);
  process.send!(report, () => process.exit(0));
});
