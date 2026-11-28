import { type ExtractJob, FIELDS, type JobOptions, jobOptions } from "@drp/core";
import { claimVersion, connect, createDocument, type Db, getDocument, LEASE_SECONDS, retryVersion } from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { type Extractor, fakeExtractor } from "./extract.js";
import { processVersion, RELEASED_RUN, STALE_RUN, sweep } from "./process.js";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379";
const pdf = Buffer.from("%PDF-1.4 test");
let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const newVersion = () => createDocument(db, { type: "invoice", title: "t", pdf });
const view = async (documentId: string) => (await getDocument(db, documentId))!;
const expireLease = (id: number) =>
  db.$client`update document_versions set lease_expires_at = now() - interval '1 second' where id = ${id}`;
const leaseLeft = async (id: number) =>
  Number(
    (await db.$client<{ s: number }[]>`
      select extract(epoch from lease_expires_at - now())::float8 as s from document_versions where id = ${id}`)[0]!.s,
  );
const runs = (id: number) =>
  db.$client<{ attempt: number; error: string | null }[]>`
    select attempt, error from extraction_runs where version_id = ${id} order by id`;
const failing = (delayMs: number) => fakeExtractor(delayMs, { fail: true });

test("a lease expires and a second worker takes over: the first worker's result is discarded", async () => {
  const { documentId, versionId } = await newVersion();
  const first = processVersion({ db, extract: fakeExtractor(400) }, versionId);
  await vi.waitFor(async () => expect((await view(documentId)).currentVersion.status).toBe("extracting"));

  await expireLease(versionId);
  expect(await processVersion({ db, extract: fakeExtractor(10) }, versionId)).toBe("extracted");
  expect(await first).toBe("stale");

  expect((await view(documentId)).values!.items).toHaveLength(FIELDS.invoice.length);
  expect(await runs(versionId)).toEqual([
    { attempt: 2, error: null },
    { attempt: 1, error: STALE_RUN },
  ]);
});

test("a stale worker's failure doesn't mark the version failed", async () => {
  const { documentId, versionId } = await newVersion();
  const first = processVersion({ db, extract: failing(200) }, versionId);
  await vi.waitFor(async () => expect((await view(documentId)).currentVersion.status).toBe("extracting"));

  await expireLease(versionId);
  const second = processVersion({ db, extract: fakeExtractor(400) }, versionId);
  expect(await first).toBe("stale");
  expect((await view(documentId)).currentVersion).toMatchObject({ status: "extracting", lastError: null });
  expect(await second).toBe("extracted");
});

test("the heartbeat keeps the lease alive, and aborts the extraction once the claim is lost", async () => {
  const { versionId } = await newVersion();
  let aborted = false;
  const slow: Extractor = (claim, signal) => {
    signal.addEventListener("abort", () => (aborted = true));
    return fakeExtractor(2000)(claim, signal);
  };
  const run = processVersion({ db, extract: slow, heartbeatMs: 50 }, versionId);

  await vi.waitFor(async () => expect(await leaseLeft(versionId)).toBeGreaterThan(0));
  await db.$client`update document_versions set lease_expires_at = now() + interval '2 seconds' where id = ${versionId}`;
  await vi.waitFor(async () => expect(await leaseLeft(versionId)).toBeGreaterThan(LEASE_SECONDS - 10));

  await db.$client`update document_versions set claim_token = gen_random_uuid() where id = ${versionId}`;
  const started = Date.now();
  expect(await run).toBe("stale");
  expect(Date.now() - started).toBeLessThan(1000);
  expect(aborted).toBe(true);
});

test("an extractor error is a failed state with a reason, and retry brings it back to extracted", async () => {
  const { documentId, versionId } = await newVersion();
  expect(await processVersion({ db, extract: failing(0) }, versionId)).toBe("failed");
  expect((await view(documentId)).currentVersion).toMatchObject({
    status: "failed",
    lastError: "fake LLM failure (FAKE_LLM_FAIL=1)",
  });
  expect(await runs(versionId)).toEqual([{ attempt: 1, error: "fake LLM failure (FAKE_LLM_FAIL=1)" }]);

  expect(await retryVersion(db, versionId)).toBe("queued");
  expect(await processVersion({ db, extract: fakeExtractor(0) }, versionId)).toBe("extracted");
  expect((await view(documentId)).currentVersion.status).toBe("extracted");
});

test("the sweep re-enqueues a queued version with no job and an extracting one whose worker died", async () => {
  const name = `extraction-test-${randomUUID()}`;
  const connection = new Redis(REDIS_URL);
  const queue = new Queue<ExtractJob>(name, { connection });
  const add = (id: number, options: JobOptions) => queue.add("extract", { versionId: id }, options);
  try {
    const queued = (await newVersion()).versionId;
    const crashed = (await newVersion()).versionId;
    const crashedThrice = (await newVersion()).versionId;
    await db.$client`update document_versions set status = 'extracting', attempts = 1 where id = ${crashed}`;
    await db.$client`update document_versions set status = 'extracting', attempts = 3 where id = ${crashedThrice}`;
    for (const id of [crashed, crashedThrice]) await expireLease(id);

    expect(await sweep(db, add)).toEqual({ failed: [crashedThrice], stranded: [queued, crashed] });
    const jobs = await queue.getJobs(["waiting"]);
    expect(jobs.map((j) => j.id).sort()).toEqual([`version-${crashed}-reclaim-1`, `version-${queued}`].sort());
  } finally {
    await queue.obliterate({ force: true });
    await queue.close();
    connection.disconnect();
  }
});

test("a finished job's id can be enqueued again", async () => {
  const name = `extraction-test-${randomUUID()}`;
  const producer = new Redis(REDIS_URL);
  const consumer = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue<ExtractJob>(name, { connection: producer });
  let processed = 0;
  const worker = new Worker<ExtractJob>(name, () => Promise.resolve(void processed++), {
    connection: consumer,
  });
  try {
    await queue.add("extract", { versionId: 1 }, jobOptions(1));
    await vi.waitFor(() => expect(processed).toBe(1));
    await vi.waitFor(async () => expect(await queue.getJob("version-1")).toBeUndefined());
    await queue.add("extract", { versionId: 1 }, jobOptions(1));
    await vi.waitFor(() => expect(processed).toBe(2));
  } finally {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    producer.disconnect();
    consumer.disconnect();
  }
});

test("a shutdown mid-extraction hands the version back: queued, attempt refunded, run logged, then extracted", async () => {
  const { documentId, versionId } = await newVersion();
  const shutdown = new AbortController();
  const run = processVersion({ db, extract: fakeExtractor(2000), shutdown: shutdown.signal }, versionId);
  await vi.waitFor(async () => expect((await view(documentId)).currentVersion.status).toBe("extracting"));

  const started = Date.now();
  shutdown.abort();
  expect(await run).toBe("released");
  expect(Date.now() - started).toBeLessThan(1000);

  const attempts = async () =>
    (await db.$client<{ attempts: number }[]>`select attempts from document_versions where id = ${versionId}`)[0]!.attempts;
  expect((await view(documentId)).currentVersion.status).toBe("queued");
  expect(await attempts()).toBe(0);
  expect(await runs(versionId)).toEqual([{ attempt: 1, error: RELEASED_RUN }]);

  expect(await processVersion({ db, extract: fakeExtractor(0) }, versionId)).toBe("extracted");
  expect(await attempts()).toBe(1);
});

test("a dead worker's job doesn't block the reclaim: a separate id per dead attempt, deduplicated", async () => {
  const name = `extraction-test-${randomUUID()}`;
  const connection = new Redis(REDIS_URL);
  const queue = new Queue<ExtractJob>(name, { connection });
  const add = (id: number, options: JobOptions) => queue.add("extract", { versionId: id }, options);
  const ids = async () => (await queue.getJobs(["waiting"])).map((j) => j.id).sort();
  try {
    const { versionId } = await newVersion();
    await claimVersion(db, versionId);
    await queue.add("extract", { versionId }, jobOptions(versionId));
    await expireLease(versionId);

    await sweep(db, add);
    await sweep(db, add);
    expect(await ids()).toEqual([`version-${versionId}`, `version-${versionId}-reclaim-1`].sort());

    await claimVersion(db, versionId);
    await expireLease(versionId);
    await sweep(db, add);
    expect(await ids()).toEqual(
      [`version-${versionId}`, `version-${versionId}-reclaim-1`, `version-${versionId}-reclaim-2`].sort(),
    );
  } finally {
    await queue.obliterate({ force: true });
    await queue.close();
    connection.disconnect();
  }
});
