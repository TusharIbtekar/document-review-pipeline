import { describe, expect, it } from "vitest";
import { evidenceAppears, normalizeWhitespace, valueInQuote } from "./text.js";

const INVOICE_TOTALS = [
  "                                              Subtotal:       $4,815.00",
  "                                              Sales Tax (8.625%): $415.29",
  "                                              Total Due:      $5,230.29",
].join("\n");

const LEASE_RENT = [
  "3. RENT. Tenant shall pay Landlord monthly rent of $2,350.00, due on",
  "the first day of each calendar month. Rent received after the fifth",
  "day of the month is subject to a late charge of $75.00.",
].join("\n");

describe("normalizeWhitespace", () => {
  it("collapses spaces, tabs, newlines and NBSP and trims", () => {
    expect(normalizeWhitespace("  Total\tDue:   $5,230.29 \r\n")).toBe("Total Due: $5,230.29");
  });

  it("keeps case", () => {
    expect(normalizeWhitespace("MERIDIAN Office")).toBe("MERIDIAN Office");
  });
});

describe("evidenceAppears", () => {
  it("matches across a run of spaces", () => {
    expect(evidenceAppears("Total Due: $5,230.29", INVOICE_TOTALS)).toBe(true);
  });

  it("matches across a line break", () => {
    expect(evidenceAppears("monthly rent of $2,350.00, due on the first day", LEASE_RENT)).toBe(true);
  });

  it("matches when the quote itself has odd whitespace", () => {
    expect(evidenceAppears(" monthly rent of $2,350.00,\ndue on  the first day\n", LEASE_RENT)).toBe(true);
  });

  it("fails on wrong case", () => {
    expect(evidenceAppears("total due: $5,230.29", INVOICE_TOTALS)).toBe(false);
  });

  it("fails on an absent quote", () => {
    expect(evidenceAppears("Total Due: $6,126.45", INVOICE_TOTALS)).toBe(false);
  });

  it.each(["", "   ", "\n\t "])("fails on an empty or whitespace-only quote %j", (q) => {
    expect(evidenceAppears(q, INVOICE_TOTALS)).toBe(false);
  });
});

describe("valueInQuote", () => {
  it("accepts a value written inside its quote, across whitespace and case", () => {
    expect(valueInQuote("$5,230.29", "Total Due:      $5,230.29")).toBe(true);
    expect(valueInQuote("twenty-four (24)", "shall be twenty-four (24)\nmonths")).toBe(true);
    expect(valueInQuote("Meridian Office Supplies LLC", "MERIDIAN OFFICE SUPPLIES LLC")).toBe(true);
  });

  it("rejects a real quote paired with a value it doesn't contain, and an empty value", () => {
    expect(valueInQuote("$9,999.00", "Total Due: $5,230.29")).toBe(false);
    expect(valueInQuote("2025-10-15", "Due Date: 2025-10-14")).toBe(false);
    expect(valueInQuote("  ", "Total Due: $5,230.29")).toBe(false);
  });
});
