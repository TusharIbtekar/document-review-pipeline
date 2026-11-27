import { type ExtractJob, FIELDS, jobOptions } from "@drp/core";
import { connect, createDocument, createVersion, type Db, getDocument } from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fakeExtractor } from "./extract.js";
import { processVersion } from "./process.js";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379";
const pdf = Buffer.from("%PDF-1.4 test");
let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const view = async (documentId: string) => (await getDocument(db, documentId))!;

test("a queued version is extracting during extraction and extracted after, one value per field", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const run = processVersion({ db, extract: fakeExtractor(300) }, versionId);

  await vi.waitFor(async () => expect((await view(documentId)).currentVersion.status).toBe("extracting"));
  expect(await run).toBe("extracted");

  const doc = await view(documentId);
  expect(doc.currentVersion.status).toBe("extracted");
  expect(doc.values!.items.map((v) => v.fieldKey)).toEqual(FIELDS.invoice.map((f) => f.field));
});

test("running the same job twice, in sequence or at once, writes the values once", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "lease", title: "t", pdf });
  const outcomes = await Promise.all([
    processVersion({ db, extract: fakeExtractor(50) }, versionId),
    processVersion({ db, extract: fakeExtractor(50) }, versionId),
  ]);
  expect(outcomes.sort()).toEqual(["extracted", "skipped"]);
  expect(await processVersion({ db, extract: fakeExtractor(0) }, versionId)).toBe("skipped");
  expect((await view(documentId)).values!.items).toHaveLength(FIELDS.lease.length);
});

test("through BullMQ: a duplicate enqueue is processed once and the version ends extracted", async () => {
  const name = `extraction-test-${randomUUID()}`;
  const producer = new Redis(REDIS_URL);
  const consumer = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue<ExtractJob>(name, { connection: producer });
  const outcomes: string[] = [];
  const worker = new Worker<ExtractJob>(
    name,
    async (job) => {
      outcomes.push(await processVersion({ db, extract: fakeExtractor(50) }, job.data.versionId));
    },
    { connection: consumer },
  );

  try {
    const { documentId, versionId } = await createDocument(db, { type: "market_report", title: "t", pdf });
    await queue.add("extract", { versionId }, jobOptions(versionId));
    await queue.add("extract", { versionId }, jobOptions(versionId));

    await vi.waitFor(async () => expect((await view(documentId)).currentVersion.status).toBe("extracted"), {
      timeout: 5000,
    });
    expect((await view(documentId)).values!.items).toHaveLength(FIELDS.market_report.length);
    expect(outcomes.filter((o) => o === "extracted")).toHaveLength(1);
  } finally {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    producer.disconnect();
    consumer.disconnect();
  }
});

test("when a version settles, the next queued version of the same document is enqueued at once", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const v2 = (await createVersion(db, documentId, pdf))!.versionId;
  const enqueued: number[] = [];
  const enqueue = (id: number) => Promise.resolve(void enqueued.push(id));

  expect(await processVersion({ db, extract: fakeExtractor(0), enqueue }, v2)).toBe("skipped");
  expect(enqueued).toEqual([]);
  expect(await processVersion({ db, extract: fakeExtractor(0, { fail: true }), enqueue }, v1)).toBe("failed");
  expect(enqueued).toEqual([v2]);
  expect(await processVersion({ db, extract: fakeExtractor(0), enqueue }, v2)).toBe("extracted");
  expect(enqueued).toEqual([v2]);
});
