import { type ExtractJob, jobOptions, QUEUE_NAME } from "@drp/core";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

export function createEnqueue(redisUrl: string, queueName = QUEUE_NAME) {
  // No offline queue: while Redis is down, add() rejects at once instead of waiting for a reconnect.
  const connection = new Redis(redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
  // ioredis emits "error" on every failed reconnect; without a listener each one is printed as unhandled.
  connection.on("error", () => {});
  const queue = new Queue<ExtractJob>(queueName, { connection });
  return {
    queue,
    enqueue: (versionId: number) => queue.add("extract", { versionId }, jobOptions(versionId)),
    close: async () => {
      await queue.close();
      connection.disconnect();
    },
  };
}
