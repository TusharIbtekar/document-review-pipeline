import { describe, expect, it } from "vitest";
import { evidenceAppears, locateQuote, normalizeWhitespace, valueInQuote } from "./text.js";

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

describe("locateQuote", () => {
  const slice = (text: string, quote: string) => {
    const r = locateQuote(text, quote);
    return r && text.slice(r.start, r.end);
  };

  it("covers the original characters of a quote spanning a line break", () => {
    expect(slice(LEASE_RENT, "monthly rent of $2,350.00, due on the first day")).toBe(
      "monthly rent of $2,350.00, due on\nthe first day",
    );
  });

  it("covers the padded spaces of the original text", () => {
    expect(locateQuote(INVOICE_TOTALS, "Total Due: $5,230.29")).toEqual({
      start: INVOICE_TOTALS.indexOf("Total Due:"),
      end: INVOICE_TOTALS.length,
    });
    expect(slice(INVOICE_TOTALS, " Total Due: \n$5,230.29 ")).toBe("Total Due:      $5,230.29");
  });

  it("returns the first occurrence", () => {
    const text = "Rent: $75.00\nLate fee: $75.00";
    expect(locateQuote(text, "$75.00")).toEqual({ start: 6, end: 12 });
  });

  it("returns null for an absent, wrongly cased or empty quote", () => {
    expect(locateQuote(INVOICE_TOTALS, "Total Due: $6,126.45")).toBeNull();
    expect(locateQuote(INVOICE_TOTALS, "total due: $5,230.29")).toBeNull();
    expect(locateQuote(INVOICE_TOTALS, "")).toBeNull();
    expect(locateQuote(INVOICE_TOTALS, " \n ")).toBeNull();
  });

  it.each([
    ["Total Due: $5,230.29", INVOICE_TOTALS],
    ["total due: $5,230.29", INVOICE_TOTALS],
    ["Sales Tax (8.625%): $415.29 Total", INVOICE_TOTALS],
    [" monthly rent of $2,350.00,\ndue on  the first day\n", LEASE_RENT],
    ["late charge of $75.00. ", LEASE_RENT],
    ["", LEASE_RENT],
  ])("finds %j exactly when evidenceAppears accepts it", (quote, text) => {
    expect(locateQuote(text, quote) !== null).toBe(evidenceAppears(quote, text));
  });
});
