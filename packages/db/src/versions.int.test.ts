import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, type Db } from "./client.js";
import { createDocument, getDocument, listDocuments } from "./documents.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";
import { type Claim, claimVersion, completeVersion, type ValueInput } from "./versions.js";

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const pdf = Buffer.from("%PDF-1.4 test");
const values: ValueInput[] = [
  { fieldKey: "invoice_number", value: "INV-1", evidenceQuote: "INV-1", gapReason: null },
  { fieldKey: "due_date", value: null, evidenceQuote: null, gapReason: "not found" },
];

async function addVersion(documentId: string, number: number, status = "queued") {
  const [row] = await db.execute<{ id: number }>(sql`
    insert into document_versions (document_id, version_number, pdf_bytes, status)
    values (${documentId}, ${number}, ${pdf}, ${status}) returning id`);
  return Number(row!.id);
}

const status = async (id: number) =>
  (await db.execute<{ status: string }>(sql`select status from document_versions where id = ${id}`))[0]!
    .status;
const valueCount = async (id: number) =>
  Number(
    (await db.execute<{ n: string }>(sql`select count(*) as n from extracted_values where version_id = ${id}`))[0]!.n,
  );

test("a queued version is claimed once", async () => {
  const { versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const claim = await claimVersion(db, versionId);
  expect(claim).toMatchObject({ versionId, documentType: "invoice", attempt: 1 });
  expect(claim!.pdf.equals(pdf)).toBe(true);
  expect(await status(versionId)).toBe("extracting");
  expect(await claimVersion(db, versionId)).toBeNull();
});

test("concurrent claims of the same version: exactly one wins", async () => {
  const { versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const claims = await Promise.all([1, 2, 3, 4].map(() => claimVersion(db, versionId)));
  expect(claims.filter(Boolean)).toHaveLength(1);
});

test("a version can't be claimed while an earlier version is queued or extracting", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const v2 = await addVersion(documentId, 2);

  expect(await claimVersion(db, v2)).toBeNull();
  const claim = await claimVersion(db, v1);
  expect(await claimVersion(db, v2)).toBeNull();

  await completeVersion(db, claim!, { parsedText: "x", values });
  expect(await claimVersion(db, v2)).not.toBeNull();
});

test("a failed earlier version does not block the next one", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await db.execute(sql`update document_versions set status = 'failed' where id = ${v1}`);
  const v2 = await addVersion(documentId, 2);
  expect(await claimVersion(db, v2)).not.toBeNull();
});

test("completion is fenced on the claim token and happens once", async () => {
  const { versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const claim = (await claimVersion(db, versionId))!;
  const stale: Claim = { ...claim, token: "00000000-0000-0000-0000-000000000000" };

  expect(await completeVersion(db, stale, { parsedText: "x", values })).toBe(false);
  expect(await status(versionId)).toBe("extracting");
  expect(await valueCount(versionId)).toBe(0);

  expect(await completeVersion(db, claim, { parsedText: "x", values })).toBe(true);
  expect(await completeVersion(db, claim, { parsedText: "x", values })).toBe(false);
  expect(await status(versionId)).toBe("extracted");
  expect(await valueCount(versionId)).toBe(2);
});

test("getDocument returns the newest extracted version's values and names that version", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  expect((await getDocument(db, documentId))!.values).toBeNull();

  await completeVersion(db, (await claimVersion(db, v1))!, { parsedText: "x", values });
  await addVersion(documentId, 2);

  const doc = (await getDocument(db, documentId))!;
  expect(doc.currentVersion).toMatchObject({ number: 2, status: "queued" });
  expect(doc.versions.map((v) => v.number)).toEqual([1, 2]);
  expect(doc.values!.versionNumber).toBe(1);
  expect(doc.values!.text).toBe("x");
  expect(doc.values!.items.map((v) => v.fieldKey)).toEqual(["invoice_number", "due_date"]);
  expect(doc.values!.items[1]).toMatchObject({ value: null, gapReason: "not found" });

  const v2view = (await getDocument(db, documentId, 2))!;
  expect(v2view.values).toEqual({ versionNumber: 2, text: null, items: [] });
  expect(await getDocument(db, "missing")).toBeNull();
});

test("listDocuments shows each document with its newest version", async () => {
  const a = await createDocument(db, { type: "invoice", title: "a", pdf });
  const b = await createDocument(db, { type: "lease", title: "b", pdf });
  await addVersion(a.documentId, 2);

  const list = await listDocuments(db);
  expect(list.map((d) => [d.id, d.title, d.currentVersion.number, d.currentVersion.status])).toEqual([
    [a.documentId, "a", 2, "queued"],
    [b.documentId, "b", 1, "queued"],
  ]);
});

test("a version extracting with an expired lease is reported as stalled, in the document and the list", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await claimVersion(db, versionId);
  const stalled = async () => [
    (await getDocument(db, documentId))!.currentVersion.stalled,
    (await listDocuments(db)).find((d) => d.id === documentId)!.currentVersion.stalled,
  ];

  expect(await stalled()).toEqual([false, false]);
  await db.execute(sql`update document_versions set lease_expires_at = now() - interval '1 second' where id = ${versionId}`);
  expect(await stalled()).toEqual([true, true]);
});
