import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, type Db } from "./client.js";
import { createDocument, getDocument } from "./documents.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";
import { claimVersion, completeVersion, createVersion, failVersion, type ValueInput } from "./versions.js";

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const pdf = Buffer.from("%PDF-1.4 test");

const V1_TEXT = `MERIDIAN OFFICE SUPPLIES LLC
482 Commerce Way, Suite 210
INVOICE
Invoice Number: INV-2025-0847
Issue Date: 2025-09-14
Due Date: 2025-10-14
Payment Terms: Net 30
Subtotal: $4,815.00
Total Due: $5,230.29`;

const V2_TEXT = `MERIDIAN OFFICE SUPPLIES LLC
482 Commerce Way, Suite 210
INVOICE (REVISED)
Invoice Number: INV-2025-0847
Issue Date: 2025-09-14
Due Date: 2025-11-13
Payment Terms: Net 60
Subtotal: $5,640.00
Total Due: $6,126.45
This revised invoice supersedes the version issued on 2025-09-14 and
reflects two additional ergonomic chairs and updated payment terms.`;

const val = (fieldKey: string, value: string | null, evidenceQuote: string | null): ValueInput => ({
  fieldKey,
  value,
  evidenceQuote,
  gapReason: value === null ? "not found" : null,
});

const V1_VALUES = [
  val("invoice_number", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
  val("issue_date", "2025-09-14", "Issue Date: 2025-09-14"),
  val("due_date", "2025-10-14", "Due Date: 2025-10-14"),
  val("vendor_name", "MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
  val("total_amount", "5230.29", "Total Due: $5,230.29"),
];

const V2_VALUES = [
  val("invoice_number", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
  val("issue_date", "2025-09-14", "Issue Date: 2025-09-14"),
  val("due_date", "2025-11-13", "Due Date: 2025-11-13"),
  val("vendor_name", "Meridian Office Supplies LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
  val("total_amount", "6126.45", "Total Due: $6,126.45"),
];

async function extract(versionId: number, text: string, values: ValueInput[]) {
  expect(await completeVersion(db, (await claimVersion(db, versionId))!, { parsedText: text, values })).toBe(true);
}

async function valueIds(versionId: number) {
  const rows = await db.execute<{ id: number; field_key: string }>(sql`
    select id, field_key from extracted_values where version_id = ${versionId}`);
  return Object.fromEntries(rows.map((r) => [r.field_key, Number(r.id)]));
}

async function review(valueId: number, action: "approve" | "correct", corrected: string | null = null) {
  const [row] = await db.execute<{ id: number }>(sql`
    insert into reviews (value_id, action, corrected_value, note, origin)
    values (${valueId}, ${action}, ${corrected}, ${action === "correct" ? "fixed casing" : null}, 'reviewer')
    returning id`);
  return Number(row!.id);
}

type Row = {
  field_key: string;
  changed: boolean;
  previous_value_id: number | null;
  origin: string | null;
  action: string | null;
  corrected_value: string | null;
  note: string | null;
  source_review_id: number | null;
};

async function state(versionId: number): Promise<Record<string, Row>> {
  const rows = await db.execute<Row>(sql`
    select ev.field_key, ev.changed, ev.previous_value_id,
           r.origin, r.action, r.corrected_value, r.note, r.source_review_id
    from extracted_values ev
    left join lateral (
      select * from reviews where value_id = ev.id order by id desc limit 1
    ) r on true
    where ev.version_id = ${versionId}`);
  return Object.fromEntries(
    rows.map((r) => [
      r.field_key,
      {
        ...r,
        previous_value_id: r.previous_value_id === null ? null : Number(r.previous_value_id),
        source_review_id: r.source_review_id === null ? null : Number(r.source_review_id),
      },
    ]),
  );
}

const snapshot = (versionId: number) =>
  db.execute(sql`
    select ev.*, coalesce(json_agg(r.* order by r.id) filter (where r.id is not null), '[]') as reviews
    from extracted_values ev left join reviews r on r.value_id = ev.id
    where ev.version_id = ${versionId} group by ev.id order by ev.id`);

async function reviewedV1() {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(v1, V1_TEXT, V1_VALUES);
  const ids = await valueIds(v1);
  const reviews = {
    invoice_number: await review(ids.invoice_number!, "approve"),
    issue_date: await review(ids.issue_date!, "approve"),
    due_date: await review(ids.due_date!, "approve"),
    vendor_name: await review(ids.vendor_name!, "correct", "Meridian Office Supplies LLC"),
    total_amount: await review(ids.total_amount!, "approve"),
  };
  return { documentId, v1, ids, reviews };
}

test("invoice v2: exactly due_date and total_amount go back to pending, the rest carry their reviews", async () => {
  const { documentId, v1, ids, reviews } = await reviewedV1();
  const before = await snapshot(v1);

  const v2 = (await createVersion(db, documentId, pdf))!;
  expect(v2.versionNumber).toBe(2);
  await extract(v2.versionId, V2_TEXT, V2_VALUES);
  const s = await state(v2.versionId);

  for (const field of ["invoice_number", "issue_date", "vendor_name"] as const) {
    expect(s[field]).toMatchObject({
      changed: false,
      previous_value_id: ids[field],
      origin: "carried_over",
      source_review_id: reviews[field],
    });
  }
  expect(s.vendor_name).toMatchObject({
    action: "correct",
    corrected_value: "Meridian Office Supplies LLC",
    note: "fixed casing",
  });
  for (const field of ["due_date", "total_amount"]) {
    expect(s[field]).toMatchObject({ changed: true, previous_value_id: ids[field], origin: null });
  }

  expect(await snapshot(v1)).toEqual(before);
});

test("an equal value whose old quote is gone from the new text is changed, not carried", async () => {
  const { documentId } = await reviewedV1();
  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(
    v2.versionId,
    V2_TEXT.replace("Invoice Number: INV-2025-0847", "Invoice No. INV-2025-0847"),
    V2_VALUES.map((v) =>
      v.fieldKey === "invoice_number" ? { ...v, evidenceQuote: "Invoice No. INV-2025-0847" } : v,
    ),
  );
  expect((await state(v2.versionId)).invoice_number).toMatchObject({ changed: true, origin: null });
});

test("an equal value quoted from a different passage is changed, with the previous value and review beside it", async () => {
  const { documentId, ids, reviews } = await reviewedV1();
  const v2 = (await createVersion(db, documentId, pdf))!;
  const quote = "supersedes the version issued on 2025-09-14";
  await extract(
    v2.versionId,
    V2_TEXT,
    V2_VALUES.map((v) => (v.fieldKey === "issue_date" ? { ...v, evidenceQuote: quote } : v)),
  );

  expect((await state(v2.versionId)).issue_date).toMatchObject({
    changed: true,
    previous_value_id: ids.issue_date,
    origin: null,
  });
  const item = (await getDocument(db, documentId))!.values!.items.find((i) => i.fieldKey === "issue_date")!;
  expect(item).toMatchObject({ value: "2025-09-14", evidenceQuote: quote, review: null, changed: true });
  expect(item.previous).toMatchObject({
    versionNumber: 1,
    value: "2025-09-14",
    evidenceQuote: "Issue Date: 2025-09-14",
    review: { id: reviews.issue_date, action: "approve", origin: "reviewer" },
  });
});

test("unchanged but never reviewed stays pending with changed false", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(v1, V1_TEXT, V1_VALUES);
  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(v2.versionId, V2_TEXT, V2_VALUES);
  expect((await state(v2.versionId)).invoice_number).toMatchObject({ changed: false, origin: null });
});

test("a gap corrected in v1 and still a gap in v2 is pending, changed false, linked to the v1 value", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(v1, V1_TEXT, V1_VALUES.map((v) => (v.fieldKey === "due_date" ? val("due_date", null, null) : v)));
  const ids = await valueIds(v1);
  await review(ids.due_date!, "correct", "2025-10-14");

  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(v2.versionId, V2_TEXT, V2_VALUES.map((v) => (v.fieldKey === "due_date" ? val("due_date", null, null) : v)));
  expect((await state(v2.versionId)).due_date).toMatchObject({
    changed: false,
    previous_value_id: ids.due_date,
    origin: null,
  });
});

test("a failed v1 leaves v2 with nothing to carry", async () => {
  const { documentId, versionId: v1 } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await failVersion(db, (await claimVersion(db, v1))!, "boom");
  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(v2.versionId, V2_TEXT, V2_VALUES);
  const s = await state(v2.versionId);
  expect(Object.values(s).every((r) => r.previous_value_id === null && !r.changed && r.origin === null)).toBe(true);
});

test("a v3 carry-over points at the v2 carried review, and compares against v2", async () => {
  const { documentId } = await reviewedV1();
  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(v2.versionId, V2_TEXT, V2_VALUES);
  const v2Reviews = await db.execute<{ id: number; field_key: string }>(sql`
    select r.id, ev.field_key from reviews r join extracted_values ev on ev.id = r.value_id
    where ev.version_id = ${v2.versionId}`);
  const v2Ids = await valueIds(v2.versionId);

  const v3 = (await createVersion(db, documentId, pdf))!;
  expect(v3.versionNumber).toBe(3);
  await extract(v3.versionId, V2_TEXT, V2_VALUES);
  const s = await state(v3.versionId);
  const carried = v2Reviews.find((r) => r.field_key === "invoice_number")!;
  expect(s.invoice_number).toMatchObject({
    origin: "carried_over",
    previous_value_id: v2Ids.invoice_number,
    source_review_id: Number(carried.id),
  });
  expect(s.due_date).toMatchObject({ changed: false, origin: null });
});

test("concurrent new versions get distinct numbers; an unknown document gets null", async () => {
  const { documentId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const made = await Promise.all([1, 2, 3].map(() => createVersion(db, documentId, pdf)));
  expect(made.map((m) => m!.versionNumber).sort()).toEqual([2, 3, 4]);
  expect(await createVersion(db, "missing", pdf)).toBeNull();
});
