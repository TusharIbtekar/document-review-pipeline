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
