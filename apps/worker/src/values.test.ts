import { FIELDS } from "@drp/core";
import { expect, test } from "vitest";
import { buildValues, EVIDENCE_NOT_FOUND, type ModelField, NOT_RETURNED, VALUE_NOT_IN_QUOTE } from "./values.js";

const text = `Invoice Number: INV-2025-0847
Issue Date: 2025-09-14
Due Date: 2025-10-14
Subtotal: $4,815.00
Total Due: $5,230.29`;

const found = (value: string, evidence_quote: string): ModelField => ({
  value,
  evidence_quote,
  not_found_reason: null,
});

test("a value whose quote is in the text is kept, normalized for its type", () => {
  const [total] = buildValues(
    FIELDS.invoice.filter((f) => f.field === "total_amount"),
    { total_amount: found("$5,230.29", "Total Due:   $5,230.29") },
    text,
  );
  expect(total).toEqual({
    fieldKey: "total_amount",
    value: "5230.29",
    evidenceQuote: "Total Due:   $5,230.29",
    gapReason: null,
  });
});

test("every expected field gets a row: invented quote, not found, and missing all become gaps", () => {
  const rows = buildValues(
    FIELDS.invoice,
    {
      invoice_number: found("INV-2025-0847", "Invoice Number: INV-2025-0847"),
      issue_date: found("2025-09-14", "Issued on September 14th"),
      due_date: { value: null, evidence_quote: null, not_found_reason: "no due date stated" },
      vendor_name: found("Meridian", "invoice number: INV-2025-0847"),
    },
    text,
  );
  expect(rows.map((r) => [r.fieldKey, r.value, r.gapReason])).toEqual([
    ["invoice_number", "INV-2025-0847", null],
    ["issue_date", null, EVIDENCE_NOT_FOUND],
    ["due_date", null, "no due date stated"],
    ["vendor_name", null, EVIDENCE_NOT_FOUND],
    ["total_amount", null, NOT_RETURNED],
  ]);
  expect(rows[1]!.evidenceQuote).toBe("Issued on September 14th");
});

test("a value with no evidence quote is a gap, and an empty not-found reason gets a default", () => {
  const rows = buildValues(
    FIELDS.invoice.slice(0, 2),
    {
      invoice_number: { value: "INV-2025-0847", evidence_quote: null, not_found_reason: null },
      issue_date: { value: "  ", evidence_quote: null, not_found_reason: "" },
    },
    text,
  );
  expect(rows.map((r) => r.gapReason)).toEqual([EVIDENCE_NOT_FOUND, "not found in the document"]);
});

test("a real quote paired with a value it doesn't contain is a gap, keeping the quote", () => {
  const [total] = buildValues(
    FIELDS.invoice.filter((f) => f.field === "total_amount"),
    { total_amount: found("$9,999.00", "Total Due: $5,230.29") },
    text,
  );
  expect(total).toEqual({
    fieldKey: "total_amount",
    value: null,
    evidenceQuote: "Total Due: $5,230.29",
    gapReason: VALUE_NOT_IN_QUOTE,
  });
});
