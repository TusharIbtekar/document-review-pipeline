import { describe, expect, it } from "vitest";
import type { ValueItem } from "./api";
import { humanize, parseRoute, shouldPoll, valueRows } from "./logic";

const item = (fieldKey: string): ValueItem => ({
  id: 1,
  fieldKey,
  value: "x",
  evidenceQuote: "x",
  gapReason: null,
});

describe("parseRoute", () => {
  it.each(["", "#", "#/", "#/documents/", "#/unknown"])("%j is the list", (hash) => {
    expect(parseRoute(hash)).toEqual({ name: "list" });
  });

  it("reads the document id and ignores a query", () => {
    expect(parseRoute("#/documents/doc-invoice-001")).toEqual({ name: "document", id: "doc-invoice-001" });
    expect(parseRoute("#/documents/doc-1?version=2")).toEqual({ name: "document", id: "doc-1" });
  });
});

describe("humanize", () => {
  it.each([
    ["total_amount", "Total amount"],
    ["average_rent_1br", "Average rent 1br"],
    ["market_report", "Market report"],
    ["queued", "Queued"],
  ])("%s -> %s", (key, label) => {
    expect(humanize(key)).toBe(label);
  });
});

describe("shouldPoll", () => {
  it("polls while anything is queued or extracting", () => {
    expect(shouldPoll([{ status: "extracted" }, { status: "queued" }])).toBe(true);
    expect(shouldPoll([{ status: "extracting" }])).toBe(true);
  });

  it("stops when everything has settled", () => {
    expect(shouldPoll([])).toBe(false);
    expect(shouldPoll([{ status: "extracted" }, { status: "failed" }])).toBe(false);
  });
});

describe("valueRows", () => {
  it("orders rows by the document type's fields", () => {
    const items = ["total_amount", "vendor_name", "invoice_number", "due_date", "issue_date"].map(item);
    expect(valueRows("invoice", items).map((r) => r.fieldKey)).toEqual([
      "invoice_number",
      "issue_date",
      "due_date",
      "vendor_name",
      "total_amount",
    ]);
  });

  it("keeps a missing field as an empty row and appends unexpected keys", () => {
    const rows = valueRows("lease", ["extra", "tenant_name"].map(item));
    expect(rows.map((r) => r.fieldKey)).toEqual([
      "tenant_name",
      "monthly_rent",
      "security_deposit",
      "lease_start",
      "term_months",
      "extra",
    ]);
    expect(rows[1]?.item).toBeUndefined();
    expect(rows[5]?.item?.fieldKey).toBe("extra");
  });

  it("falls back to response order for an unknown type", () => {
    expect(valueRows("memo", ["b", "a"].map(item)).map((r) => r.fieldKey)).toEqual(["b", "a"]);
  });
});
