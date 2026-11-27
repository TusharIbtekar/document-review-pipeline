import { type ExtractJob, QUEUE_NAME } from "@drp/core";
import { connect } from "@drp/db";
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { fakeExtractor, notImplementedExtractor } from "./extract.js";
import { processVersion } from "./process.js";

const db = connect(process.env.DATABASE_URL ?? "postgres://drp@localhost:5432/drp");
const connection = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: null,
});
const extract =
  process.env.FAKE_LLM === "1"
    ? fakeExtractor(Number(process.env.FAKE_LLM_DELAY_MS ?? 1000))
    : notImplementedExtractor;

const worker = new Worker<ExtractJob>(
  QUEUE_NAME,
  async (job) => {
    const outcome = await processVersion(db, extract, job.data.versionId);
    console.log(`version ${job.data.versionId}: ${outcome}`);
  },
  { connection, concurrency: 4 },
);

worker.on("ready", () => console.log(`worker ready (fake llm: ${process.env.FAKE_LLM === "1"})`));
worker.on("failed", (job, err) => console.error(`version ${job?.data.versionId}: ${err.message}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void worker
      .close()
      .then(() => db.$client.end())
      .then(() => process.exit(0));
  });
}
