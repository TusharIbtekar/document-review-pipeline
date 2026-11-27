import { claimVersion, completeVersion, type Db } from "@drp/db";
import type { Extractor } from "./extract.js";

export type Outcome = "skipped" | "extracted" | "stale";

export async function processVersion(
  db: Db,
  extract: Extractor,
  versionId: number,
): Promise<Outcome> {
  const claim = await claimVersion(db, versionId);
  if (!claim) return "skipped";
  const result = await extract(claim);
  return (await completeVersion(db, claim, result)) ? "extracted" : "stale";
}
