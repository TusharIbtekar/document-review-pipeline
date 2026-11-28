import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, type Db } from "./client.js";
import { createDocument, getDocument } from "./documents.js";
import { getProgress } from "./reviews.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";
import { claimVersion, completeVersion, createVersion, type ValueInput } from "./versions.js";

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const pdf = Buffer.from("%PDF-1.4 test");
const text = "Invoice Number: INV-1";
const values: ValueInput[] = [
  { fieldKey: "invoice_number", value: "INV-1", evidenceQuote: "Invoice Number: INV-1", gapReason: null },
];

async function extract(versionId: number) {
  await completeVersion(db, (await claimVersion(db, versionId))!, { parsedText: text, values });
}

// Two concurrent reviews are written one after the other under the document lock, but created_at is each
// transaction's start time: the review saved last can carry the earlier timestamp. This stages that outcome.
test("the review saved last is the current one, even when its transaction started first", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(versionId);
  const [value] = await db.execute<{ id: number }>(sql`select id from extracted_values where version_id = ${versionId}`);
  const valueId = Number(value!.id);

  await db.execute(sql`
    insert into reviews (value_id, action, origin, created_at)
    values (${valueId}, 'approve', 'reviewer', now())`);
  const [savedLast] = await db.execute<{ id: number }>(sql`
    insert into reviews (value_id, action, corrected_value, origin, created_at)
    values (${valueId}, 'correct', 'INV-2', 'reviewer', now() - interval '1 second')
    returning id`);

  const item = (await getDocument(db, documentId))!.values!.items[0]!;
  expect(item.review).toMatchObject({ id: Number(savedLast!.id), action: "correct", correctedValue: "INV-2" });
  expect(await getProgress(db, documentId)).toMatchObject({ approved: 0, corrected: 1, pending: 0 });

  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(v2.versionId);
  const carried = (await getDocument(db, documentId))!.values!.items[0]!;
  expect(carried.review).toMatchObject({ origin: "carried_over", action: "correct", correctedValue: "INV-2" });
  expect(carried.previous!.review).toMatchObject({ id: Number(savedLast!.id), action: "correct" });
  const [source] = await db.execute<{ source_review_id: number }>(sql`
    select source_review_id from reviews where id = ${carried.review!.id}`);
  expect(Number(source!.source_review_id)).toBe(Number(savedLast!.id));
});
