import type { FieldType } from "./fields.js";
import { evidenceAppears } from "./text.js";
import { valuesEqual } from "./values.js";

export function compareField(
  type: FieldType,
  prev: { value: string | null; evidenceQuote: string | null },
  next: { value: string | null },
  newText: string,
): { changed: boolean; canCarry: boolean } {
  if (prev.value === null || next.value === null) {
    return { changed: !(prev.value === null && next.value === null), canCarry: false };
  }
  const unchanged =
    prev.evidenceQuote !== null &&
    evidenceAppears(prev.evidenceQuote, newText) &&
    valuesEqual(type, prev.value, next.value);
  return { changed: !unchanged, canCarry: unchanged };
}
