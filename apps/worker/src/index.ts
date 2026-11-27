import { type ExtractJob, jobOptions, QUEUE_NAME } from "@drp/core";
import { connect } from "@drp/db";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { fakeExtractor, notImplementedExtractor } from "./extract.js";
import { processVersion, sweep } from "./process.js";

const SWEEP_MS = 30_000;
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const db = connect(process.env.DATABASE_URL ?? "postgres://drp@localhost:5432/drp");
const extract =
  process.env.FAKE_LLM === "1"
    ? fakeExtractor(Number(process.env.FAKE_LLM_DELAY_MS ?? 1000), {
        fail: process.env.FAKE_LLM_FAIL === "1",
      })
    : notImplementedExtractor;

const worker = new Worker<ExtractJob>(
  QUEUE_NAME,
  async (job) => {
    const outcome = await processVersion({ db, extract }, job.data.versionId);
    console.log(`version ${job.data.versionId}: ${outcome}`);
  },
  { connection: new Redis(redisUrl, { maxRetriesPerRequest: null }), concurrency: 4 },
);
worker.on("failed", (job, err) => console.error(`version ${job?.data.versionId}: ${err.message}`));

const producer = new Redis(redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
producer.on("error", () => {});
const queue = new Queue<ExtractJob>(QUEUE_NAME, { connection: producer });
const enqueue = (id: number) => queue.add("extract", { versionId: id }, jobOptions(id));

async function runSweep() {
  try {
    const { failed, stranded } = await sweep(db, enqueue);
    for (const id of failed) console.log(`version ${id}: failed, too many attempts`);
    if (stranded.length > 0) console.log(`sweep: enqueued versions ${stranded.join(", ")}`);
  } catch (err) {
    console.error(`sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

await queue.waitUntilReady();
console.log(`worker ready (fake llm: ${process.env.FAKE_LLM === "1"})`);
await runSweep();
const sweeper = setInterval(() => void runSweep(), SWEEP_MS);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(sweeper);
    void Promise.all([worker.close(), queue.close()])
      .then(() => db.$client.end())
      .then(() => process.exit(0));
  });
}
