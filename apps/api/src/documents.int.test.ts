import { claimVersion, completeVersion, connect, type Db, failVersion, getDocument, recordRun } from "@drp/db";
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
    values: { versionNumber: 1, text: "Invoice Number: INV-1", items: [{ fieldKey: "invoice_number", value: "INV-1" }] },
  });

  expect((await app.inject(`/documents/${documentId}?version=1`)).json()).toMatchObject({
    values: { versionNumber: 1, text: "Invoice Number: INV-1" },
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
  expect((await app.inject({ method: "POST", url: "/versions/99999999999999999999/retry" })).statusCode).toBe(404);
});

test("POST /documents/:id/versions adds version 2 as queued; it waits while version 1 is extracting", async () => {
  const enqueued: number[] = [];
  const app = buildApp({ db, enqueue: (id) => Promise.resolve(void enqueued.push(id)) });
  const v1 = (await app.inject({ method: "POST", url: "/documents", ...(await upload()) })).json<{
    documentId: string;
    versionId: number;
  }>();
  const v1Claim = (await claimVersion(db, v1.versionId))!;

  const res = await app.inject({
    method: "POST",
    url: `/documents/${v1.documentId}/versions`,
    ...(await multipartBody({ file: { data: invoice, filename: "invoice-001.v2.pdf" } })),
  });
  expect(res.statusCode).toBe(201);
  const v2 = res.json<{ versionId: number; versionNumber: number; status: string }>();
  expect(v2).toMatchObject({ documentId: v1.documentId, versionNumber: 2, status: "queued" });
  expect(enqueued).toEqual([v1.versionId, v2.versionId]);

  expect(await claimVersion(db, v2.versionId)).toBeNull();
  await completeVersion(db, v1Claim, { parsedText: "x", values: [] });
  expect(await claimVersion(db, v2.versionId)).not.toBeNull();

  const doc = (await app.inject(`/documents/${v1.documentId}`)).json<{ versions: { number: number }[] }>();
  expect(doc.versions.map((v) => v.number)).toEqual([1, 2]);
});

test("POST /documents/:id/versions rejects a non-PDF and an unknown document", async () => {
  const app = buildApp({ db, enqueue: () => Promise.resolve() });
  const { documentId } = (await app.inject({ method: "POST", url: "/documents", ...(await upload()) })).json<{
    documentId: string;
  }>();
  const notPdf = await multipartBody({ file: { data: Buffer.from("hello"), filename: "a.pdf" } });
  expect((await app.inject({ method: "POST", url: `/documents/${documentId}/versions`, ...notPdf })).statusCode).toBe(400);
  const pdf = await multipartBody({ file: { data: invoice, filename: "a.pdf" } });
  expect((await app.inject({ method: "POST", url: "/documents/nope/versions", ...pdf })).statusCode).toBe(404);
});

test("GET /versions/:id/runs lists each attempt's prompt, raw response and error, oldest first", async () => {
  const app = buildApp({ db, enqueue: () => Promise.resolve() });
  const { versionId } = (await app.inject({ method: "POST", url: "/documents", ...(await upload()) })).json<{
    versionId: number;
  }>();
  const runs = () => app.inject(`/versions/${versionId}/runs`);
  expect((await runs()).json()).toEqual([]);

  await recordRun(db, { versionId, attempt: 1, prompt: '{"model":"m"}', rawResponse: null, error: "LLM extraction failed: 529" });
  await recordRun(db, { versionId, attempt: 2, prompt: '{"model":"m"}', rawResponse: '{"id":"msg"}', error: null });
  const res = await runs();
  expect(res.statusCode).toBe(200);
  const body = res.json<{ attempt: number; error: string | null; prompt: string; rawResponse: string | null; createdAt: string }[]>();
  expect(body.map((r) => [r.attempt, r.error, r.rawResponse])).toEqual([
    [1, "LLM extraction failed: 529", null],
    [2, null, '{"id":"msg"}'],
  ]);
  expect(body[0]!.prompt).toBe('{"model":"m"}');
  expect(new Date(body[0]!.createdAt).toISOString()).toBe(body[0]!.createdAt);

  expect((await app.inject("/versions/999999/runs")).statusCode).toBe(404);
  expect((await app.inject("/versions/abc/runs")).statusCode).toBe(404);
});
