import { claimVersion, completeVersion, connect, type Db, type ValueInput } from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "./app.js";
import { multipartBody } from "./test-helpers.js";

const fixture = (name: string) => readFile(new URL(`../../../fixtures/documents/${name}`, import.meta.url));
const [v1Pdf, v2Pdf] = await Promise.all([fixture("invoice-001.pdf"), fixture("invoice-001.v2.pdf")]);

const V1_TEXT = `MERIDIAN OFFICE SUPPLIES LLC
Invoice Number: INV-2025-0847
Issue Date: 2025-09-14
Due Date: 2025-10-14
Total Due: $5,230.29`;
const V2_TEXT = `MERIDIAN OFFICE SUPPLIES LLC
INVOICE (REVISED)
Invoice Number: INV-2025-0847
Issue Date: 2025-09-14
Due Date: 2025-11-13
Total Due: $6,126.45
This revised invoice supersedes the version issued on 2025-09-14 and`;

const val = (fieldKey: string, value: string | null, evidenceQuote: string | null): ValueInput => ({
  fieldKey,
  value,
  evidenceQuote,
  gapReason: value === null ? "not found" : null,
});

let db: Db;
beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

interface Item {
  id: number;
  fieldKey: string;
  value: string | null;
  changed: boolean;
  review: { origin: string; action: string; correctedValue: string | null } | null;
  previous: {
    versionNumber: number;
    value: string | null;
    review: { action: string; correctedValue: string | null } | null;
  } | null;
}
interface Doc {
  currentVersion: { number: number; status: string };
  values: { versionNumber: number; items: Item[] };
}

const extract = async (versionId: number, parsedText: string, values: ValueInput[]) =>
  completeVersion(db, (await claimVersion(db, versionId))!, { parsedText, values });

test("invoice v2: three reviews carry over, the two changed values are pending beside their v1 value and review", async () => {
  const app = buildApp({ db, enqueue: () => Promise.resolve() });
  const upload = await multipartBody({ type: "invoice", file: { data: v1Pdf, filename: "invoice-001.pdf" } });
  const { documentId, versionId: v1 } = (await app.inject({ method: "POST", url: "/documents", ...upload })).json<{
    documentId: string;
    versionId: number;
  }>();
  await extract(v1, V1_TEXT, [
    val("invoice_number", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
    val("issue_date", "2025-09-14", "Issue Date: 2025-09-14"),
    val("due_date", "2025-10-14", "Due Date: 2025-10-14"),
    val("vendor_name", "MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
    val("total_amount", "5230.29", "Total Due: $5,230.29"),
  ]);

  const get = async (q = "") => (await app.inject(`/documents/${documentId}${q}`)).json<Doc>();
  const reviewOf = (id: number, body: object) =>
    app.inject({ method: "POST", url: `/values/${id}/review`, payload: body });
  for (const item of (await get()).values.items) {
    const body =
      item.fieldKey === "vendor_name"
        ? { action: "correct", correctedValue: "Meridian Office Supplies LLC", note: "casing" }
        : { action: "approve" };
    expect((await reviewOf(item.id, body)).statusCode).toBe(201);
  }
  const v1Before = await get("?version=1");

  const v2Upload = await multipartBody({ file: { data: v2Pdf, filename: "invoice-001.v2.pdf" } });
  const v2 = (await app.inject({ method: "POST", url: `/documents/${documentId}/versions`, ...v2Upload })).json<{
    versionId: number;
  }>();
  expect((await get()).values.versionNumber).toBe(1);

  await extract(v2.versionId, V2_TEXT, [
    val("invoice_number", "INV-2025-0847", "Invoice Number: INV-2025-0847"),
    val("issue_date", "2025-09-14", "supersedes the version issued on 2025-09-14"),
    val("due_date", "2025-11-13", "Due Date: 2025-11-13"),
    val("vendor_name", "Meridian Office Supplies LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
    val("total_amount", "6126.45", "Total Due: $6,126.45"),
  ]);

  const doc = await get();
  expect(doc.currentVersion).toMatchObject({ number: 2, status: "extracted" });
  expect(doc.values.versionNumber).toBe(2);
  const byField = Object.fromEntries(doc.values.items.map((i) => [i.fieldKey, i]));

  for (const f of ["invoice_number", "issue_date", "vendor_name"]) {
    expect(byField[f]).toMatchObject({ changed: false, review: { origin: "carried_over" } });
  }
  expect(byField.vendor_name!.review).toMatchObject({ action: "correct", correctedValue: "Meridian Office Supplies LLC" });

  expect(byField.due_date).toMatchObject({
    value: "2025-11-13",
    changed: true,
    review: null,
    previous: { versionNumber: 1, value: "2025-10-14", review: { action: "approve" } },
  });
  expect(byField.total_amount).toMatchObject({
    value: "6126.45",
    changed: true,
    review: null,
    previous: { versionNumber: 1, value: "5230.29", review: { action: "approve" } },
  });

  const progress = (await app.inject(`/documents/${documentId}/progress`)).json<Record<string, unknown>>();
  expect(progress).toEqual({ versionNumber: 2, total: 5, pending: 2, approved: 0, corrected: 0, carriedOver: 3 });

  expect((await get("?version=1")).values).toEqual(v1Before.values);
  const v1Value = v1Before.values.items[0]!;
  expect((await reviewOf(v1Value.id, { action: "approve" })).statusCode).toBe(409);
});
