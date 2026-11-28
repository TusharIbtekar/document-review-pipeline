import { type JobOptions, jobOptions, reclaimJobOptions } from "@drp/core";
import {
  type Claim,
  claimVersion,
  completeVersion,
  type Db,
  extendLease,
  failVersion,
  nextQueuedVersion,
  recordRun,
  releaseVersion,
  sweepStranded,
} from "@drp/db";
import { setTimeout as sleep } from "node:timers/promises";
import { type Extraction, ExtractionError, type Extractor } from "./extract.js";

export type Outcome = "skipped" | "extracted" | "failed" | "stale" | "released";

export const STALE_RUN = "discarded: the claim was lost to another worker";
export const RELEASED_RUN = "released: the worker shut down before the extraction finished";

export interface ProcessDeps {
  db: Db;
  extract: Extractor;
  heartbeatMs?: number;
  enqueue?: (versionId: number) => Promise<unknown>;
  save?: typeof completeVersion;
  saveRetryMs?: number[];
  shutdown?: AbortSignal;
  record?: typeof recordRun;
}

// Driver errors wrap the SQL and its parameters; the database's own message is the part worth showing.
function dbErrorText(err: unknown): string {
  const cause = (err as { cause?: unknown }).cause;
  const source = cause instanceof Error ? cause : err;
  return (source instanceof Error ? source.message : String(source)).slice(0, 300);
}

async function saveWithRetry(
  save: typeof completeVersion,
  args: Parameters<typeof completeVersion>,
  retryMs: number[],
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await save(...args);
    } catch (err) {
      if (attempt >= retryMs.length) throw err;
      await sleep(retryMs[attempt]);
    }
  }
}

export async function processVersion(deps: ProcessDeps, versionId: number): Promise<Outcome> {
  const claim = await claimVersion(deps.db, versionId);
  if (!claim) return "skipped";
  const outcome = await runClaim(deps, claim);
  if ((outcome === "extracted" || outcome === "failed") && deps.enqueue) {
    const next = await nextQueuedVersion(deps.db, claim.documentId);
    if (next !== null) await deps.enqueue(next).catch(() => {});
  }
  return outcome;
}

async function runClaim(deps: ProcessDeps, claim: Claim): Promise<Outcome> {
  const {
    db,
    extract,
    heartbeatMs = 10_000,
    save = completeVersion,
    saveRetryMs = [1_000, 3_000],
    record = recordRun,
  } = deps;

  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    extendLease(db, claim).then(
      (held) => held || lost.abort(),
      () => {},
    );
  }, heartbeatMs);
  // The run log is for debugging: failing to write it must never skip the state change that follows.
  const log = (run: Partial<Extraction>, error: string | null) =>
    record(db, {
      versionId: claim.versionId,
      attempt: claim.attempt,
      prompt: run.prompt ?? null,
      rawResponse: run.rawResponse ?? null,
      error,
    }).catch((err: unknown) => {
      console.error(`version ${claim.versionId}: could not write the run log: ${dbErrorText(err)}`);
    });

  try {
    let result: Extraction;
    try {
      const stop = deps.shutdown ? AbortSignal.any([lost.signal, deps.shutdown]) : lost.signal;
      result = await extract(claim, stop);
    } catch (err) {
      const run = err instanceof ExtractionError ? err : {};
      if (lost.signal.aborted) {
        await log(run, STALE_RUN);
        return "stale";
      }
      if (deps.shutdown?.aborted) {
        const released = await releaseVersion(db, claim);
        await log(run, released ? RELEASED_RUN : STALE_RUN);
        return released ? "released" : "stale";
      }
      const message = err instanceof Error ? err.message : String(err);
      await log(run, message);
      return (await failVersion(db, claim, message)) ? "failed" : "stale";
    }
    let completed: boolean;
    try {
      completed = await saveWithRetry(save, [db, claim, result], saveRetryMs);
    } catch (err) {
      const message = `could not save the extraction: ${dbErrorText(err)}`;
      await log(result, message);
      let failed: boolean;
      try {
        failed = await failVersion(db, claim, message);
      } catch {
        throw err; // The database is unreachable: the lease expires and the sweeper retries.
      }
      return failed ? "failed" : "stale";
    }
    await log(result, completed ? null : STALE_RUN);
    return completed ? "extracted" : "stale";
  } finally {
    clearInterval(heartbeat);
  }
}

export async function sweep(db: Db, add: (versionId: number, options: JobOptions) => Promise<unknown>) {
  const { failed, stranded } = await sweepStranded(db);
  await Promise.all(
    stranded.map((v) => add(v.id, v.expired ? reclaimJobOptions(v.id, v.attempts) : jobOptions(v.id))),
  );
  return { failed, stranded: stranded.map((v) => v.id) };
}
