import type { DocumentView, Progress, ReviewView } from "@drp/core";
import {
  claimVersion,
  completeVersion,
  connect,
  createDocument,
  type Db,
  listDocuments,
  type ValueInput,
} from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "./app.js";

let db: Db;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
  app = buildApp({ db, enqueue: () => Promise.resolve() });
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const pdf = Buffer.from("%PDF-1.4 test");
const values: ValueInput[] = [
  { fieldKey: "invoice_number", value: "INV-1", evidenceQuote: "INV-1", gapReason: null },
  { fieldKey: "total_amount", value: "5230.29", evidenceQuote: "$5,230.29", gapReason: null },
  { fieldKey: "due_date", value: null, evidenceQuote: null, gapReason: "not found" },
];

async function addVersion(documentId: string, number: number) {
  const [row] = await db.$client<{ id: string }[]>`
    insert into document_versions (document_id, version_number, pdf_bytes)
    values (${documentId}, ${number}, ${pdf}) returning id`;
  return Number(row!.id);
}

async function extract(versionId: number) {
  await completeVersion(db, (await claimVersion(db, versionId))!, { parsedText: "x", values });
}

async function extractedInvoice() {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(versionId);
  return documentId;
}

const view = async (documentId: string, version = "") =>
  (await app.inject(`/documents/${documentId}${version && `?version=${version}`}`)).json<DocumentView>();
const item = async (documentId: string, fieldKey: string, version = "") =>
  (await view(documentId, version)).values!.items.find((i) => i.fieldKey === fieldKey)!;
const progress = async (documentId: string) =>
  (await app.inject(`/documents/${documentId}/progress`)).json<Progress>();
const review = (valueId: number | string, payload?: Record<string, unknown>) =>
  app.inject({ method: "POST", url: `/values/${valueId}/review`, ...(payload && { payload }) });
const reviewRows = async (valueId: number) =>
  db.$client<{ action: string; corrected_value: string | null }[]>`
    select action, corrected_value from reviews where value_id = ${valueId} order by id`;

const counts = (p: Partial<Progress>): Progress => ({
  versionNumber: 1,
  total: 3,
  pending: 0,
  approved: 0,
  corrected: 0,
  carriedOver: 0,
  ...p,
});

test("approve moves one value from pending to approved", async () => {
  const documentId = await extractedInvoice();
  expect(await progress(documentId)).toEqual(counts({ pending: 3 }));

  const { id } = await item(documentId, "invoice_number");
  const res = await review(id, { action: "approve", note: "  matches the PDF  " });

  expect(res.statusCode).toBe(201);
  const { id: reviewId, valueId, createdAt, ...rest } = res.json<ReviewView & { valueId: number }>();
  expect(reviewId).toBeTypeOf("number");
  expect(valueId).toBe(id);
  expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  expect(rest).toEqual({ action: "approve", correctedValue: null, note: "matches the PDF", origin: "reviewer" });

  expect(await progress(documentId)).toEqual(counts({ pending: 2, approved: 1 }));
  expect((await item(documentId, "invoice_number")).review).toEqual({ id: reviewId, createdAt, ...rest });
});

test("a correction needs a value, is normalized, and leaves the extracted value untouched", async () => {
  const documentId = await extractedInvoice();
  const { id } = await item(documentId, "total_amount");

  for (const correctedValue of [undefined, "   ", 5300]) {
    const payload = { action: "correct", ...(correctedValue !== undefined && { correctedValue }) };
    const res = await review(id, payload);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(/correctedValue/);
  }
  expect(await reviewRows(id)).toEqual([]);

  const res = await review(id, { action: "correct", correctedValue: " $5,300.00 ", note: "   " });
  expect(res.statusCode).toBe(201);
  expect(res.json()).toMatchObject({ action: "correct", correctedValue: "5300.00", note: null });

  const after = await item(documentId, "total_amount");
  expect(after).toMatchObject({
    value: "5230.29",
    evidenceQuote: "$5,230.29",
    review: { action: "correct", correctedValue: "5300.00", origin: "reviewer" },
  });
  expect(await progress(documentId)).toEqual(counts({ pending: 2, corrected: 1 }));
});

test("a correction that doesn't parse for its field type is rejected; text fields take anything", async () => {
  const documentId = await extractedInvoice();
  const due = await item(documentId, "due_date");
  const total = await item(documentId, "total_amount");
  const invoiceNumber = await item(documentId, "invoice_number");

  for (const bad of ["next Tuesday", "2025-02-30", "14/10/2025"]) {
    const res = await review(due.id, { action: "correct", correctedValue: bad });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toBe(
      "due_date must be a date like 2025-10-14, October 14, 2025 or 14 October 2025",
    );
  }
  const money = await review(total.id, { action: "correct", correctedValue: "five grand" });
  expect(money.statusCode).toBe(400);
  expect(money.json<{ error: string }>().error).toBe("total_amount must be an amount like 5230.29 or $5,230.29");
  expect(await reviewRows(due.id)).toEqual([]);
  expect(await reviewRows(total.id)).toEqual([]);

  expect((await review(due.id, { action: "correct", correctedValue: "October 14, 2025" })).statusCode).toBe(201);
  expect(await reviewRows(due.id)).toEqual([{ action: "correct", corrected_value: "2025-10-14" }]);
  expect((await review(invoiceNumber.id, { action: "correct", correctedValue: "anything, really" })).statusCode).toBe(201);
});

test("a second review wins and both rows are kept", async () => {
  const documentId = await extractedInvoice();
  const { id } = await item(documentId, "invoice_number");

  await review(id, { action: "approve" });
  const second = (await review(id, { action: "correct", correctedValue: "INV-2" })).json<{ id: number }>();

  expect((await item(documentId, "invoice_number")).review).toMatchObject({
    id: second.id,
    action: "correct",
    correctedValue: "INV-2",
  });
  expect(await progress(documentId)).toEqual(counts({ pending: 2, corrected: 1 }));
  expect(await reviewRows(id)).toEqual([
    { action: "approve", corrected_value: null },
    { action: "correct", corrected_value: "INV-2" },
  ]);

  await review(id, { action: "approve" });
  expect(await progress(documentId)).toEqual(counts({ pending: 2, approved: 1 }));
  expect(await reviewRows(id)).toHaveLength(3);
});

test("a gap can be approved and can be corrected", async () => {
  const documentId = await extractedInvoice();
  const { id } = await item(documentId, "due_date");

  expect((await review(id, { action: "approve", note: "not in the PDF" })).statusCode).toBe(201);
  expect(await progress(documentId)).toEqual(counts({ pending: 2, approved: 1 }));

  expect((await review(id, { action: "correct", correctedValue: "Oct 14, 2025" })).statusCode).toBe(201);
  expect(await item(documentId, "due_date")).toMatchObject({
    value: null,
    gapReason: "not found",
    review: { action: "correct", correctedValue: "2025-10-14" },
  });
  expect(await progress(documentId)).toEqual(counts({ pending: 2, corrected: 1 }));
});

test("only the newest extracted version can be reviewed; a queued or extracting newer one does not block", async () => {
  const documentId = await extractedInvoice();
  const v1Value = (await item(documentId, "invoice_number")).id;
  const v2 = await addVersion(documentId, 2);

  expect((await review(v1Value, { action: "approve" })).statusCode).toBe(201);
  const claim = (await claimVersion(db, v2))!;
  expect((await review(v1Value, { action: "approve" })).statusCode).toBe(201);

  await completeVersion(db, claim, { parsedText: "x", values });
  const rejected = await review(v1Value, { action: "correct", correctedValue: "INV-9" });
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json<{ error: string }>().error).toMatch(/newest extracted version/);
  expect(await reviewRows(v1Value)).toHaveLength(2);

  expect(await progress(documentId)).toEqual(counts({ versionNumber: 2, pending: 3 }));
  const v2Value = (await item(documentId, "invoice_number")).id;
  expect((await review(v2Value, { action: "approve" })).statusCode).toBe(201);
  expect((await item(documentId, "invoice_number", "1")).review).toMatchObject({ action: "approve" });
});

test("unknown ids return 404 and bad input returns 400", async () => {
  const documentId = await extractedInvoice();
  const { id } = await item(documentId, "invoice_number");

  expect((await review(999999, { action: "approve" })).statusCode).toBe(404);
  expect((await review("abc", { action: "approve" })).statusCode).toBe(400);
  expect((await review("99999999999999999999", { action: "approve" })).statusCode).toBe(400);
  expect((await review(id, { action: "reject" })).statusCode).toBe(400);
  expect((await review(id)).statusCode).toBe(400);
  expect((await review(id, { action: "approve", note: 1 })).statusCode).toBe(400);
  expect(await reviewRows(id)).toEqual([]);

  const missing = await app.inject("/documents/nope/progress");
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toEqual({ error: "document not found" });
});

test("GET /documents includes progress per row, and the counts add up to total", async () => {
  const reviewed = await extractedInvoice();
  const { documentId: queued } = await createDocument(db, { type: "lease", title: "q", pdf });

  const [approved, corrected, carried] = (await view(reviewed)).values!.items;
  await review(approved!.id, { action: "approve" });
  await review(corrected!.id, { action: "correct", correctedValue: "5300.00" });
  await db.$client`
    insert into reviews (value_id, action, origin, source_review_id)
    select ${carried!.id}, 'approve', 'carried_over', id from reviews where value_id = ${approved!.id}`;

  const list = (await app.inject("/documents")).json<Awaited<ReturnType<typeof listDocuments>>>();
  expect(Object.fromEntries(list.map((d) => [d.id, d.progress]))).toEqual({
    [reviewed]: counts({ approved: 1, corrected: 1, carriedOver: 1 }),
    [queued]: { versionNumber: null, total: 0, pending: 0, approved: 0, corrected: 0, carriedOver: 0 },
  });
  for (const { progress: p } of list) {
    expect(p.pending + p.approved + p.corrected + p.carriedOver).toBe(p.total);
  }
  expect(await progress(queued)).toEqual(list.find((d) => d.id === queued)!.progress);
});
