import {
  type Claim,
  claimVersion,
  completeVersion,
  type Db,
  extendLease,
  failVersion,
  nextQueuedVersion,
  recordRun,
  sweepStranded,
} from "@drp/db";
import { type Extraction, ExtractionError, type Extractor } from "./extract.js";

export type Outcome = "skipped" | "extracted" | "failed" | "stale";

export const STALE_RUN = "discarded: the claim was lost to another worker";

export interface ProcessDeps {
  db: Db;
  extract: Extractor;
  heartbeatMs?: number;
  enqueue?: (versionId: number) => Promise<unknown>;
}

export async function processVersion(deps: ProcessDeps, versionId: number): Promise<Outcome> {
  const claim = await claimVersion(deps.db, versionId);
  if (!claim) return "skipped";
  const outcome = await runClaim(deps, claim);
  if (outcome !== "stale" && deps.enqueue) {
    const next = await nextQueuedVersion(deps.db, claim.documentId);
    if (next !== null) await deps.enqueue(next).catch(() => {});
  }
  return outcome;
}

async function runClaim(deps: ProcessDeps, claim: Claim): Promise<Outcome> {
  const { db, extract, heartbeatMs = 20_000 } = deps;

  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    extendLease(db, claim).then(
      (held) => held || lost.abort(),
      () => {},
    );
  }, heartbeatMs);
  const log = (run: Partial<Extraction>, error: string | null) =>
    recordRun(db, {
      versionId: claim.versionId,
      attempt: claim.attempt,
      prompt: run.prompt ?? null,
      rawResponse: run.rawResponse ?? null,
      error,
    });

  try {
    let result: Extraction;
    try {
      result = await extract(claim, lost.signal);
    } catch (err) {
      const run = err instanceof ExtractionError ? err : {};
      if (lost.signal.aborted) {
        await log(run, STALE_RUN);
        return "stale";
      }
      const message = err instanceof Error ? err.message : String(err);
      await log(run, message);
      return (await failVersion(db, claim, message)) ? "failed" : "stale";
    }
    const completed = await completeVersion(db, claim, result);
    await log(result, completed ? null : STALE_RUN);
    return completed ? "extracted" : "stale";
  } finally {
    clearInterval(heartbeat);
  }
}

export async function sweep(db: Db, enqueue: (versionId: number) => Promise<unknown>) {
  const result = await sweepStranded(db);
  await Promise.all(result.stranded.map((id) => enqueue(id)));
  return result;
}
