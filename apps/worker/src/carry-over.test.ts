import { compareField, evidenceAppears, FIELDS } from "@drp/core";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { parsePdf } from "./pdf.js";

const fixture = async (name: string) =>
  parsePdf(await readFile(new URL(`../../../fixtures/documents/${name}`, import.meta.url)));
const [v1Text, v2Text] = await Promise.all([fixture("invoice-001.pdf"), fixture("invoice-001.v2.pdf")]);

// What Claude Haiku returned for v1 in a real run, as stored: canonical value and verbatim quote.
const v1: Record<string, { value: string; evidenceQuote: string }> = {
  invoice_number: { value: "INV-2025-0847", evidenceQuote: "Invoice Number: INV-2025-0847" },
  issue_date: { value: "2025-09-14", evidenceQuote: "Issue Date: 2025-09-14" },
  due_date: { value: "2025-10-14", evidenceQuote: "Due Date: 2025-10-14" },
  vendor_name: { value: "MERIDIAN OFFICE SUPPLIES LLC", evidenceQuote: "MERIDIAN OFFICE SUPPLIES LLC" },
  total_amount: { value: "5230.29", evidenceQuote: "Total Due: $5,230.29" },
};
// v2's quotes as stored from a real run; the vendor name's case differs from v1 to exercise the value comparison.
const v2: Record<string, { value: string; evidenceQuote: string }> = {
  invoice_number: { value: "INV-2025-0847", evidenceQuote: "Invoice Number: INV-2025-0847" },
  issue_date: { value: "2025-09-14", evidenceQuote: "Issue Date: 2025-09-14" },
  due_date: { value: "2025-11-13", evidenceQuote: "Due Date: 2025-11-13" },
  vendor_name: { value: "Meridian Office Supplies LLC", evidenceQuote: "MERIDIAN OFFICE SUPPLIES LLC" },
  total_amount: { value: "6126.45", evidenceQuote: "Total Due: $6,126.45" },
};

test("every v1 quote is verbatim in the parsed v1 PDF", () => {
  for (const f of FIELDS.invoice) expect(evidenceAppears(v1[f.field]!.evidenceQuote, v1Text)).toBe(true);
});

test("on the real invoice PDFs, exactly due_date and total_amount change and the rest carry over", () => {
  const carried: string[] = [];
  const changed: string[] = [];
  for (const { field, type } of FIELDS.invoice) {
    const result = compareField(type, v1[field]!, v2[field]!, v2Text);
    (result.canCarry ? carried : changed).push(field);
    expect(result.changed).toBe(!result.canCarry);
  }
  expect(carried).toEqual(["invoice_number", "issue_date", "vendor_name"]);
  expect(changed).toEqual(["due_date", "total_amount"]);
});
