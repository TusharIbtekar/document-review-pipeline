export const QUEUE_NAME = "extraction";

export interface ExtractJob {
  versionId: number;
}

// BullMQ rejects digit-only custom ids, and ignores an add whose id still exists, so finished jobs are removed.
export const jobOptions = (versionId: number) => ({
  jobId: `version-${versionId}`,
  removeOnComplete: true,
  removeOnFail: true,
});

export type JobOptions = ReturnType<typeof jobOptions>;

// A killed worker's job keeps `version-N` in BullMQ's active list until BullMQ's stall check frees it;
// a reclaim gets its own id per dead attempt, so the sweep isn't ignored meanwhile.
export const reclaimJobOptions = (versionId: number, deadAttempt: number): JobOptions => ({
  ...jobOptions(versionId),
  jobId: `version-${versionId}-reclaim-${deadAttempt}`,
});
