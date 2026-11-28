import { type ExtractJob, type JobOptions, jobOptions, QUEUE_NAME } from "@drp/core";
import { connect } from "@drp/db";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { chooseExtractor } from "./extract.js";
import { processVersion, sweep } from "./process.js";

const SWEEP_MS = 10_000;
// compose gives the worker 30s (stop_grace_period) before SIGKILL; hand back what's still running before then.
const SHUTDOWN_DEADLINE_MS = 25_000;
const shutdown = new AbortController();
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const db = connect(process.env.DATABASE_URL ?? "postgres://drp@localhost:5432/drp");
const extract = chooseExtractor(process.env);

const worker = new Worker<ExtractJob>(
  QUEUE_NAME,
  async (job) => {
    const outcome = await processVersion({ db, extract, enqueue, shutdown: shutdown.signal }, job.data.versionId);
    console.log(`version ${job.data.versionId}: ${outcome}`);
  },
  { connection: new Redis(redisUrl, { maxRetriesPerRequest: null }), concurrency: 4 },
);
worker.on("failed", (job, err) => console.error(`version ${job?.data.versionId}: ${err.message}`));

const producer = new Redis(redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
producer.on("error", () => {});
const queue = new Queue<ExtractJob>(QUEUE_NAME, { connection: producer });
const add = (id: number, options: JobOptions) => queue.add("extract", { versionId: id }, options);
const enqueue = (id: number) => add(id, jobOptions(id));

async function runSweep() {
  try {
    const { failed, stranded } = await sweep(db, add);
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
    const deadline = setTimeout(() => shutdown.abort(), SHUTDOWN_DEADLINE_MS);
    void Promise.all([worker.close(), queue.close()])
      .then(() => {
        clearTimeout(deadline);
        return db.$client.end();
      })
      .then(() => process.exit(0));
  });
}
