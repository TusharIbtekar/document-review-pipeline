import { describe, expect, it } from "vitest";
import { compareField } from "./carry-over.js";
import type { FieldType } from "./fields.js";
import { evidenceAppears } from "./text.js";

const INVOICE_V1 = [
  "MERIDIAN OFFICE SUPPLIES LLC",
  "482 Commerce Way, Suite 210",
  "Eastport, CA 94702",
  "INVOICE",
  "Invoice Number: INV-2025-0847",
  "Issue Date: 2025-09-14",
  "Due Date: 2025-10-14",
  "Payment Terms: Net 30",
  "Bill To:",
  "Lomi Labs Inc.",
  "900 Mission Street, Floor 5",
  "San Francisco, CA 94103",
  "Description                              Qty     Unit Price      Amount",
  "----------------------------------------------------------------------",
  "Standing desk, model SD-400               4        $589.00    $2,356.00",
  "Ergonomic chair, model EC-220             4        $412.50    $1,650.00",
  "Monitor arm, dual, model MA-2             6         $89.00      $534.00",
  "Delivery and assembly                     1        $275.00      $275.00",
  "----------------------------------------------------------------------",
  "                                              Subtotal:       $4,815.00",
  "                                              Sales Tax (8.625%): $415.29",
  "                                              Total Due:      $5,230.29",
  "Please reference the invoice number on all payments.",
  "Payments by ACH to the account on file. A late fee of 1.5% per month",
  "applies to balances outstanding past the due date.",
].join("\n");

const INVOICE_V2 = [
  "MERIDIAN OFFICE SUPPLIES LLC",
  "482 Commerce Way, Suite 210",
  "Eastport, CA 94702",
  "INVOICE (REVISED)",
  "Invoice Number: INV-2025-0847",
  "Issue Date: 2025-09-14",
  "Due Date: 2025-11-13",
  "Payment Terms: Net 60",
  "Bill To:",
  "Lomi Labs Inc.",
  "900 Mission Street, Floor 5",
  "San Francisco, CA 94103",
  "Description                              Qty     Unit Price      Amount",
  "----------------------------------------------------------------------",
  "Standing desk, model SD-400               4        $589.00    $2,356.00",
  "Ergonomic chair, model EC-220             6        $412.50    $2,475.00",
  "Monitor arm, dual, model MA-2             6         $89.00      $534.00",
  "Delivery and assembly                     1        $275.00      $275.00",
  "----------------------------------------------------------------------",
  "                                              Subtotal:       $5,640.00",
  "                                              Sales Tax (8.625%): $486.45",
  "                                              Total Due:      $6,126.45",
  "This revised invoice supersedes the version issued on 2025-09-14 and",
  "reflects two additional ergonomic chairs and updated payment terms.",
  "Please reference the invoice number on all payments.",
  "Payments by ACH to the account on file. A late fee of 1.5% per month",
  "applies to balances outstanding past the due date.",
].join("\n");

const LEASE_V1 = [
  "2. TERM. The initial term of this Lease shall be twenty-four (24)",
  "months, commencing on March 1, 2025 and ending on February 28, 2027,",
  "unless terminated earlier in accordance with this Agreement.",
  "3. RENT. Tenant shall pay Landlord monthly rent of $2,350.00, due on",
  "the first day of each calendar month. Rent received after the fifth",
  "day of the month is subject to a late charge of $75.00.",
].join("\n");

const UNCHANGED = { changed: false, canCarry: true };
const CHANGED = { changed: true, canCarry: false };

function compare(
  type: FieldType,
  prevValue: string | null,
  quote: string | null,
  nextValue: string | null,
  text = INVOICE_V2,
  nextQuote = nextValue === null ? null : quote,
) {
  return compareField(type, { value: prevValue, evidenceQuote: quote }, { value: nextValue, evidenceQuote: nextQuote }, text);
}

describe("compareField on invoice v1 -> v2", () => {
  it("uses fixture text where the v1 quotes are real", () => {
    for (const q of ["Invoice Number: INV-2025-0847", "Due Date: 2025-10-14", "Total Due: $5,230.29"]) {
      expect(evidenceAppears(q, INVOICE_V1)).toBe(true);
    }
  });

  it.each<[string, FieldType, string, string, string]>([
    ["invoice_number", "string", "INV-2025-0847", "Invoice Number: INV-2025-0847", "INV-2025-0847"],
    ["issue_date", "date", "2025-09-14", "Issue Date: 2025-09-14", "2025-09-14"],
    ["vendor_name", "string", "MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC", "Meridian Office Supplies LLC"],
  ])("%s is unchanged and can carry", (_field, type, prevValue, quote, nextValue) => {
    expect(compare(type, prevValue, quote, nextValue)).toEqual(UNCHANGED);
  });

  it.each<[string, FieldType, string, string, string]>([
    ["due_date", "date", "2025-10-14", "Due Date: 2025-10-14", "2025-11-13"],
    ["total_amount", "money", "5230.29", "Total Due:      $5,230.29", "6126.45"],
  ])("%s is changed", (_field, type, prevValue, quote, nextValue) => {
    expect(compare(type, prevValue, quote, nextValue)).toEqual(CHANGED);
  });

  it("issue_date is changed when v2 quotes the new sentence instead of the header line, even with an equal value", () => {
    expect(evidenceAppears("issued on 2025-09-14", INVOICE_V2)).toBe(true);
    expect(compare("date", "2025-09-14", "Issue Date: 2025-09-14", "2025-09-14", INVOICE_V2, "issued on 2025-09-14")).toEqual(
      CHANGED,
    );
  });

  it("is unchanged when the new quote differs from the old one only in whitespace", () => {
    expect(
      compare("string", "INV-2025-0847", "Invoice Number: INV-2025-0847", "INV-2025-0847", INVOICE_V2, "Invoice Number:\nINV-2025-0847"),
    ).toEqual(UNCHANGED);
  });

  it("is changed when the old quote is gone from the new text, even with equal values", () => {
    expect(compare("string", "INV-2025-0847", "INVOICE\nInvoice Number: INV-2025-0847", "INV-2025-0847")).toEqual(CHANGED);
    expect(compare("money", "5230.29", "Total Due: $5,230.29", "5230.29")).toEqual(CHANGED);
  });

  it("is changed when the previous value has no evidence quote", () => {
    expect(compare("string", "INV-2025-0847", null, "INV-2025-0847")).toEqual(CHANGED);
  });
});

describe("compareField with shifted text", () => {
  it("is unchanged when lines are added above and the parser joins lines with spaces", () => {
    const leaseV2 = ["1. PARTIES. A new clause added in this revision.", LEASE_V1.replaceAll("\n", " ")].join("\n\n");
    const quote = "monthly rent of $2,350.00, due on\nthe first day";
    expect(evidenceAppears(quote, LEASE_V1)).toBe(true);
    expect(compare("money", "2350.00", quote, "2350.00", leaseV2, "monthly rent of $2,350.00, due on the first day")).toEqual(
      UNCHANGED,
    );
  });
});

describe("compareField with gaps", () => {
  it("gap in both versions is not changed and does not carry", () => {
    expect(compare("money", null, null, null)).toEqual({ changed: false, canCarry: false });
  });

  it("gap then value is changed and does not carry", () => {
    expect(compare("string", null, null, "INV-2025-0847")).toEqual(CHANGED);
  });

  it("value then gap is changed and does not carry", () => {
    expect(compare("string", "INV-2025-0847", "Invoice Number: INV-2025-0847", null)).toEqual(CHANGED);
  });
});
