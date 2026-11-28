import { FIELDS, isDocumentType, locateQuote } from "@drp/core";
import type { Progress, Review, Status, ValueItem } from "./api";

export type Route = { name: "list" } | { name: "document"; id: string; version: number | undefined };

export function parseRoute(hash: string): Route {
  const match = /^#\/documents\/([^/?]+)(?:\?(.*))?/.exec(hash);
  if (!match?.[1]) return { name: "list" };
  const version = new URLSearchParams(match[2]).get("version");
  const valid = version !== null && /^[1-9]\d*$/.test(version);
  return { name: "document", id: match[1], version: valid ? Number(version) : undefined };
}

export const humanize = (key: string) => {
  const s = key.replaceAll("_", " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export type RunOutcome = "ok" | "failed" | "released" | "stale";

// The worker writes "released: ..." for a shutdown hand-back and "discarded: ..." for a lost claim.
export function runOutcome(error: string | null): RunOutcome {
  if (error === null) return "ok";
  if (error.startsWith("released:")) return "released";
  if (error.startsWith("discarded:")) return "stale";
  return "failed";
}

export function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw) as unknown, null, 2);
  } catch {
    return raw;
  }
}

export const inProgress = (status: Status) => status === "queued" || status === "extracting";

export const statusLabel = (v: { status: Status; stalled: boolean }) => (v.stalled ? "Stalled" : humanize(v.status));

export const needsAttention = (d: {
  currentVersion: { status: Status; stalled: boolean };
  progress: Pick<Progress, "pending">;
}) => d.currentVersion.status === "failed" || d.currentVersion.stalled || d.progress.pending > 0;

export const shouldPoll = (versions: { status: Status }[]) => versions.some((v) => inProgress(v.status));

// Idle pages still poll slowly, so an upload made elsewhere (another tab, curl) shows up.
export const pollDelay = (busy: boolean) => (busy ? 2_000 : 15_000);

// A missing `item` is a field the extraction never returned; it is shown as a gap, not dropped.
export function valueRows(type: string, items: ValueItem[]) {
  const expected = isDocumentType(type) ? FIELDS[type].map((f) => f.field) : [];
  const unexpected = items.map((i) => i.fieldKey).filter((k) => !expected.includes(k));
  const rows = [...expected, ...unexpected].map((fieldKey) => ({
    fieldKey,
    item: items.find((i) => i.fieldKey === fieldKey),
  }));
  return [...rows.filter((r) => !r.item?.review), ...rows.filter((r) => r.item?.review)];
}

export type DisplayState = "pending" | "changed" | "approved" | "corrected" | "carried_over";

export function displayState(item: ValueItem): { state: DisplayState; gap: boolean } {
  const gap = item.value === null;
  const { review } = item;
  if (!review) return { state: item.changed ? "changed" : "pending", gap };
  if (review.origin === "carried_over") return { state: "carried_over", gap };
  return { state: review.action === "approve" ? "approved" : "corrected", gap };
}

export function stateLabel(item: ValueItem, readOnly: boolean) {
  const { state, gap } = displayState(item);
  const v = item.previous ? `v${item.previous.versionNumber}` : "the previous version";
  const todo = readOnly ? "not reviewed" : "needs review";
  if (state === "pending") return readOnly ? "Not reviewed" : "Needs review";
  if (state === "changed") return `Changed since ${v}, ${todo}`;
  if (state === "approved") return gap ? "Confirmed absent" : "Approved";
  if (state === "corrected") return "Corrected";
  return `Carried over from ${v}, ${item.review?.action === "correct" ? "corrected" : "approved"}`;
}

export function describeReview(value: string | null, review: Review | null) {
  if (!review) return `${value ?? "no value"}, not reviewed`;
  if (review.action === "approve") return value === null ? "no value, confirmed absent" : `${value}, approved`;
  return `${value === null ? "no value extracted" : `extracted ${value}`}, corrected to ${review.correctedValue ?? ""}`;
}

// decisions.md section 6: changed values, and reviewed gaps that are still gaps, show the previous version.
export const previousShown = (item: ValueItem) =>
  item.review === null && (item.changed || item.previous?.review) ? item.previous : null;

// A gap's quote is the model's, rejected by validation (decisions.md section 3).
export function quoteView(item: ValueItem, text: string | null) {
  if (!item.evidenceQuote) return null;
  const range = text === null ? null : locateQuote(text, item.evidenceQuote);
  return { quote: item.evidenceQuote, rejected: item.value === null, range, notFound: text !== null && range === null };
}

export function splitAt(text: string, range: { start: number; end: number } | null) {
  if (!range) return [text, "", ""] as const;
  return [text.slice(0, range.start), text.slice(range.start, range.end), text.slice(range.end)] as const;
}

export function countProgress(items: ValueItem[]) {
  const count = (...states: DisplayState[]) => items.filter((i) => states.includes(displayState(i).state)).length;
  return {
    total: items.length,
    pending: count("pending", "changed"),
    approved: count("approved"),
    corrected: count("corrected"),
    carriedOver: count("carried_over"),
  };
}

export function progressText(p: Pick<Progress, "total" | "pending" | "carriedOver">) {
  if (p.total === 0) return "No values yet";
  const text = p.pending === 0 ? `All ${p.total} reviewed` : `${p.pending} of ${p.total} pending`;
  return p.carriedOver > 0 ? `${text}, ${p.carriedOver} carried over` : text;
}
