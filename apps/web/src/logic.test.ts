import { describe, expect, it } from "vitest";
import type { Review, ValueItem } from "./api";
import {
  countProgress,
  describeReview,
  displayState,
  humanize,
  needsAttention,
  parseRoute,
  prettyJson,
  pollDelay,
  previousShown,
  progressText,
  runOutcome,
  quoteView,
  shouldPoll,
  splitAt,
  stateLabel,
  statusLabel,
  valueRows,
} from "./logic";

const item = (fieldKey: string): ValueItem => ({
  id: 1,
  fieldKey,
  value: "x",
  evidenceQuote: "x",
  gapReason: null,
  review: null,
  changed: false,
  previous: null,
});

const itemWith = (fieldKey: string, extra: Partial<ValueItem>): ValueItem => ({ ...item(fieldKey), ...extra });

const review = (extra: Partial<Review> = {}): Review => ({
  id: 1,
  action: "approve",
  correctedValue: null,
  note: null,
  origin: "reviewer",
  createdAt: "2026-11-28T00:00:00.000Z",
  ...extra,
});

const corrected = (correctedValue: string, extra: Partial<Review> = {}) =>
  review({ action: "correct", correctedValue, ...extra });

const previous = (extra: Partial<NonNullable<ValueItem["previous"]>> = {}): ValueItem["previous"] => ({
  versionNumber: 1,
  value: "2025-10-14",
  evidenceQuote: "Due: October 14, 2025",
  gapReason: null,
  review: null,
  ...extra,
});

const gap = { value: null, evidenceQuote: null, gapReason: "not found in the document" };

describe("parseRoute", () => {
  it.each(["", "#", "#/", "#/documents/", "#/unknown"])("%j is the list", (hash) => {
    expect(parseRoute(hash)).toEqual({ name: "list" });
  });

  it("reads the document id and an optional version", () => {
    expect(parseRoute("#/documents/doc-invoice-001")).toEqual({ name: "document", id: "doc-invoice-001" });
    expect(parseRoute("#/documents/doc-1?version=2")).toEqual({ name: "document", id: "doc-1", version: 2 });
  });

  it.each(["?version=0", "?version=-1", "?version=1.5", "?version=abc", "?version=", "?other=2"])(
    "ignores %s",
    (query) => {
      expect(parseRoute(`#/documents/doc-1${query}`)).toEqual({ name: "document", id: "doc-1", version: undefined });
    },
  );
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

  it("puts rows without a review first, each group in field order", () => {
    const items = [
      itemWith("invoice_number", { review: review() }),
      itemWith("issue_date", { review: review({ origin: "carried_over" }) }),
      itemWith("due_date", { changed: true }),
      itemWith("vendor_name", { review: corrected("Meridian") }),
      item("total_amount"),
    ];
    expect(valueRows("invoice", items).map((r) => r.fieldKey)).toEqual([
      "due_date",
      "total_amount",
      "invoice_number",
      "issue_date",
      "vendor_name",
    ]);
  });

  it("keeps a field the extraction never returned with the rows needing review", () => {
    const items = ["invoice_number", "issue_date", "vendor_name", "total_amount"].map((k) =>
      itemWith(k, { review: review() }),
    );
    expect(valueRows("invoice", items).map((r) => r.fieldKey)[0]).toBe("due_date");
  });
});

describe("displayState", () => {
  it.each<[string, Partial<ValueItem>, string]>([
    ["no review", {}, "pending"],
    ["no review on a changed value", { changed: true }, "changed"],
    ["an approval", { review: review() }, "approved"],
    ["a correction", { review: corrected("5300") }, "corrected"],
    ["a carried-over approval", { review: review({ origin: "carried_over" }) }, "carried_over"],
    ["a carried-over correction", { review: corrected("5300", { origin: "carried_over" }) }, "carried_over"],
    ["a reviewed changed value", { changed: true, review: review() }, "approved"],
  ])("%s is %s", (_, extra, state) => {
    expect(displayState(itemWith("f", extra)).state).toBe(state);
  });

  it("flags gaps whatever their review", () => {
    expect(displayState(itemWith("f", gap))).toEqual({ state: "pending", gap: true });
    expect(displayState(itemWith("f", { ...gap, review: review() }))).toEqual({ state: "approved", gap: true });
    expect(displayState(itemWith("f", { ...gap, review: corrected("12") }))).toEqual({ state: "corrected", gap: true });
    expect(displayState(item("f")).gap).toBe(false);
  });
});

describe("stateLabel", () => {
  it("says what needs review, and says less in a read-only view", () => {
    expect(stateLabel(item("f"), false)).toBe("Needs review");
    expect(stateLabel(item("f"), true)).toBe("Not reviewed");
    const changed = itemWith("f", { changed: true, previous: previous() });
    expect(stateLabel(changed, false)).toBe("Changed since v1, needs review");
    expect(stateLabel(changed, true)).toBe("Changed since v1, not reviewed");
  });

  it("names the version a review carried over from, and its action", () => {
    const carried = (r: Review) => itemWith("f", { review: r, previous: previous({ versionNumber: 2 }) });
    expect(stateLabel(carried(review({ origin: "carried_over" })), false)).toBe("Carried over from v2, approved");
    expect(stateLabel(carried(corrected("5300", { origin: "carried_over" })), false)).toBe(
      "Carried over from v2, corrected",
    );
  });

  it("calls an approved gap confirmed absent", () => {
    expect(stateLabel(itemWith("f", { ...gap, review: review() }), false)).toBe("Confirmed absent");
    expect(stateLabel(itemWith("f", { review: review() }), false)).toBe("Approved");
    expect(stateLabel(itemWith("f", { review: corrected("5300") }), false)).toBe("Corrected");
  });
});

describe("describeReview", () => {
  it.each<[string | null, Review | null, string]>([
    ["2025-10-14", null, "2025-10-14, not reviewed"],
    [null, null, "no value, not reviewed"],
    ["2025-10-14", review(), "2025-10-14, approved"],
    [null, review(), "no value, confirmed absent"],
    ["5230.29", corrected("5300"), "extracted 5230.29, corrected to 5300"],
    [null, corrected("5300"), "no value extracted, corrected to 5300"],
  ])("%j with %j", (value, r, text) => {
    expect(describeReview(value, r)).toBe(text);
  });
});

describe("previousShown", () => {
  it("shows the previous version beside a changed pending value", () => {
    const prev = previous({ review: review() });
    expect(previousShown(itemWith("f", { changed: true, previous: prev }))).toBe(prev);
    expect(previousShown(itemWith("f", { changed: true, previous: previous() }))).not.toBeNull();
  });

  it("shows a previous review beside a gap that is still a gap", () => {
    const prev = previous({ ...gap, review: corrected("2025-11-13") });
    expect(previousShown(itemWith("f", { ...gap, previous: prev }))).toBe(prev);
  });

  it("hides it once reviewed, or when there is nothing to compare", () => {
    expect(previousShown(itemWith("f", { changed: true, previous: previous(), review: review() }))).toBeNull();
    expect(previousShown(itemWith("f", { previous: previous() }))).toBeNull();
    expect(previousShown(itemWith("f", { changed: true }))).toBeNull();
  });
});

describe("countProgress", () => {
  it("counts changed values as pending and carried-over reviews apart from the reviewer's", () => {
    const items = [
      item("a"),
      itemWith("b", { changed: true }),
      itemWith("c", { review: review() }),
      itemWith("d", { review: corrected("1") }),
      itemWith("e", { review: review({ origin: "carried_over" }) }),
      itemWith("f", { review: corrected("1", { origin: "carried_over" }) }),
    ];
    expect(countProgress(items)).toEqual({ total: 6, pending: 2, approved: 1, corrected: 1, carriedOver: 2 });
  });
});

describe("progressText", () => {
  it.each([
    [{ total: 0, pending: 0, carriedOver: 0 }, "No values yet"],
    [{ total: 5, pending: 2, carriedOver: 0 }, "2 of 5 pending"],
    [{ total: 5, pending: 2, carriedOver: 3 }, "2 of 5 pending, 3 carried over"],
    [{ total: 5, pending: 0, carriedOver: 0 }, "All 5 reviewed"],
    [{ total: 5, pending: 0, carriedOver: 5 }, "All 5 reviewed, 5 carried over"],
  ])("%j -> %s", (p, text) => {
    expect(progressText(p)).toBe(text);
  });
});

describe("needsAttention", () => {
  const doc = (status: "queued" | "extracting" | "extracted" | "failed", stalled: boolean, pending: number) => ({
    currentVersion: { status, stalled },
    progress: { pending },
  });

  it("flags a failed or stalled version and pending reviews", () => {
    expect(needsAttention(doc("failed", false, 0))).toBe(true);
    expect(needsAttention(doc("extracting", true, 0))).toBe(true);
    expect(needsAttention(doc("extracted", false, 2))).toBe(true);
    expect(needsAttention(doc("queued", false, 1))).toBe(true);
  });

  it("leaves out documents that are fully reviewed or still running normally", () => {
    expect(needsAttention(doc("extracted", false, 0))).toBe(false);
    expect(needsAttention(doc("extracting", false, 0))).toBe(false);
    expect(needsAttention(doc("queued", false, 0))).toBe(false);
  });
});

describe("statusLabel", () => {
  it("names an extracting version whose lease expired as stalled, and other states as themselves", () => {
    expect(statusLabel({ status: "extracting", stalled: true })).toBe("Stalled");
    expect(statusLabel({ status: "extracting", stalled: false })).toBe("Extracting");
    expect(statusLabel({ status: "queued", stalled: false })).toBe("Queued");
    expect(statusLabel({ status: "failed", stalled: false })).toBe("Failed");
  });
});

describe("pollDelay", () => {
  it("polls fast while something is in progress and slowly when idle, never stopping", () => {
    expect(pollDelay(true)).toBe(2_000);
    expect(pollDelay(false)).toBe(15_000);
  });
});

describe("quoteView", () => {
  const text = "Due Date: 2025-11-13\nTotal Due:      $6,126.45";

  it("locates an accepted quote in the version's text", () => {
    const view = quoteView(itemWith("total_amount", { evidenceQuote: "Total Due: $6,126.45" }), text);
    expect(view).toMatchObject({ quote: "Total Due: $6,126.45", rejected: false, notFound: false });
    expect(text.slice(view!.range!.start, view!.range!.end)).toBe("Total Due:      $6,126.45");
  });

  it("marks a gap's quote as rejected, and locates it when it is in the text", () => {
    const view = quoteView(itemWith("due_date", { ...gap, evidenceQuote: "Due Date: 2025-11-13" }), text);
    expect(view).toEqual({
      quote: "Due Date: 2025-11-13",
      rejected: true,
      range: { start: 0, end: 20 },
      notFound: false,
    });
  });

  it("says a rejected quote that is not in the text is not found, with nothing to highlight", () => {
    const view = quoteView(itemWith("due_date", { ...gap, evidenceQuote: "Due: 2025-11-14" }), text);
    expect(view).toMatchObject({ rejected: true, range: null, notFound: true });
  });

  it("claims nothing about the text when there is none", () => {
    expect(quoteView(itemWith("f", { evidenceQuote: "fake" }), null)).toEqual({
      quote: "fake",
      rejected: false,
      range: null,
      notFound: false,
    });
    expect(quoteView(itemWith("f", { ...gap, evidenceQuote: "Due: 2025-11-14" }), null)).toMatchObject({
      rejected: true,
      notFound: false,
    });
  });

  it("has nothing to show for a value without a quote", () => {
    expect(quoteView(itemWith("f", gap), text)).toBeNull();
    expect(quoteView(itemWith("f", { evidenceQuote: "" }), text)).toBeNull();
  });
});

describe("splitAt", () => {
  it("splits the text around a range, keeping the original whitespace", () => {
    expect(splitAt("Subtotal\nTotal Due:   $5\nEnd", { start: 9, end: 24 })).toEqual([
      "Subtotal\n",
      "Total Due:   $5",
      "\nEnd",
    ]);
  });

  it("returns the whole text before an empty match when there is no range", () => {
    expect(splitAt("Total Due: $5", null)).toEqual(["Total Due: $5", "", ""]);
  });
});

describe("runOutcome", () => {
  it("reads an attempt's outcome from its stored error", () => {
    expect(runOutcome(null)).toBe("ok");
    expect(runOutcome("released: the worker shut down before the extraction finished")).toBe("released");
    expect(runOutcome("discarded: the claim was lost to another worker")).toBe("stale");
    expect(runOutcome("LLM extraction failed: 529 overloaded")).toBe("failed");
  });
});

describe("prettyJson", () => {
  it("indents JSON and leaves anything else as it is", () => {
    expect(prettyJson('{"a":1,"b":[2]}')).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}');
    expect(prettyJson("not json")).toBe("not json");
  });
});
