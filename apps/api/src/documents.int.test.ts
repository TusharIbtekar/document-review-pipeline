import { claimVersion, completeVersion, connect, type Db, failVersion, getDocument } from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { buildApp } from "./app.js";
import { createEnqueue } from "./queue.js";
import { multipartBody } from "./test-helpers.js";

const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379";
const invoice = await readFile(new URL("../../../fixtures/documents/invoice-001.pdf", import.meta.url));
const upload = () => multipartBody({ type: "invoice", file: { data: invoice, filename: "invoice-001.pdf" } });

let db: Db;
const queue = createEnqueue(REDIS_URL, `extraction-test-${randomUUID()}`);

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(async () => {
  await queue.queue.obliterate({ force: true });
  await queue.close();
  await db.$client.end();
});

const status = async (documentId: string) => (await getDocument(db, documentId))?.currentVersion.status;

test("upload returns 201 at once, stores the version as queued and enqueues one job", async () => {
  const app = buildApp({ db, enqueue: queue.enqueue });
  const res = await app.inject({ method: "POST", url: "/documents", ...(await upload()) });

  expect(res.statusCode).toBe(201);
  const body = res.json<{ documentId: string; versionId: number; versionNumber: number; status: string }>();
  expect(body).toMatchObject({ versionNumber: 1, status: "queued" });
  expect(await status(body.documentId)).toBe("queued");
  await vi.waitFor(async () => {
    expect((await queue.queue.getJob(`version-${body.versionId}`))?.data).toEqual({ versionId: body.versionId });
  });
});

test("upload with Redis unreachable still returns 201 within a second and the row is queued", async () => {
  const deadRedis = createEnqueue("redis://127.0.0.1:1", "unreachable");
  const app = buildApp({ db, enqueue: deadRedis.enqueue });
  const started = Date.now();
  const res = await app.inject({ method: "POST", url: "/documents", ...(await upload()) });

  expect(Date.now() - started).toBeLessThan(1000);
  expect(res.statusCode).toBe(201);
  expect(await status(res.json<{ documentId: string }>().documentId)).toBe("queued");
  await deadRedis.close();
});

test("GET /documents/:id names the version its values come from", async () => {
  const app = buildApp({ db, enqueue: () => Promise.resolve() });
  const { documentId, versionId } = (
    await app.inject({ method: "POST", url: "/documents", ...(await upload()) })
  ).json<{ documentId: string; versionId: number }>();

  const before = (await app.inject(`/documents/${documentId}`)).json<{ values: unknown }>();
  expect(before).toMatchObject({ currentVersion: { number: 1, status: "queued" }, values: null });

  await completeVersion(db, (await claimVersion(db, versionId))!, {
    parsedText: "Invoice Number: INV-1",
    values: [{ fieldKey: "invoice_number", value: "INV-1", evidenceQuote: "INV-1", gapReason: null }],
  });
  const after = (await app.inject(`/documents/${documentId}`)).json<Record<string, unknown>>();
  expect(after).toMatchObject({
    currentVersion: { number: 1, status: "extracted" },
    values: { versionNumber: 1, items: [{ fieldKey: "invoice_number", value: "INV-1" }] },
  });

  expect((await app.inject(`/documents/${documentId}?version=2`)).statusCode).toBe(404);
  expect((await app.inject(`/documents/${documentId}?version=abc`)).statusCode).toBe(400);
  expect((await app.inject("/documents/nope")).statusCode).toBe(404);
});

test("POST /versions/:id/retry re-queues a failed version once, and refuses anything else", async () => {
  const enqueued: number[] = [];
  const app = buildApp({ db, enqueue: (id) => Promise.resolve(void enqueued.push(id)) });
  const { documentId, versionId } = (
    await app.inject({ method: "POST", url: "/documents", ...(await upload()) })
  ).json<{ documentId: string; versionId: number }>();
  const retry = () => app.inject({ method: "POST", url: `/versions/${versionId}/retry` });

  expect((await retry()).statusCode).toBe(409);
  await failVersion(db, (await claimVersion(db, versionId))!, "LLM error");

  const ok = await retry();
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual({ versionId, status: "queued" });
  expect(await status(documentId)).toBe("queued");
  expect(enqueued).toEqual([versionId, versionId]);

  const again = await retry();
  expect(again.statusCode).toBe(409);
  expect(again.json<{ error: string }>().error).toMatch(/only a failed version/);
  expect((await app.inject({ method: "POST", url: "/versions/999999/retry" })).statusCode).toBe(404);
});
