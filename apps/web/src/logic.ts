import { FIELDS, isDocumentType } from "@drp/core";
import type { Status, ValueItem } from "./api";

export type Route = { name: "list" } | { name: "document"; id: string };

export function parseRoute(hash: string): Route {
  const id = /^#\/documents\/([^/?]+)/.exec(hash)?.[1];
  return id ? { name: "document", id } : { name: "list" };
}

export const humanize = (key: string) => {
  const s = key.replaceAll("_", " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export const inProgress = (status: Status) => status === "queued" || status === "extracting";

export const shouldPoll = (versions: { status: Status }[]) => versions.some((v) => inProgress(v.status));

// A missing `item` is a field the extraction never returned; it is shown as a gap, not dropped.
export function valueRows(type: string, items: ValueItem[]) {
  const expected = isDocumentType(type) ? FIELDS[type].map((f) => f.field) : [];
  const unexpected = items.map((i) => i.fieldKey).filter((k) => !expected.includes(k));
  return [...expected, ...unexpected].map((fieldKey) => ({
    fieldKey,
    item: items.find((i) => i.fieldKey === fieldKey),
  }));
}
