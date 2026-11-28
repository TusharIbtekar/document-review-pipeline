import { evidenceAppears, type FieldDef, normalizeValue, valueInQuote } from "@drp/core";
import type { ValueInput } from "@drp/db";

export interface ModelField {
  value: string | null;
  evidence_quote: string | null;
  not_found_reason: string | null;
}

export const NOT_RETURNED = "the model did not return this field";
export const EVIDENCE_NOT_FOUND = "the quoted evidence does not appear in the document text";
export const VALUE_NOT_IN_QUOTE = "the value does not appear in its evidence quote";

export function buildValues(
  fields: readonly FieldDef[],
  answer: Partial<Record<string, ModelField>>,
  text: string,
): ValueInput[] {
  return fields.map(({ field, type }) => {
    const a = answer[field];
    const gap = (gapReason: string, evidenceQuote: string | null = null): ValueInput => ({
      fieldKey: field,
      value: null,
      evidenceQuote,
      gapReason,
    });
    if (!a) return gap(NOT_RETURNED);
    const value = a.value?.trim();
    if (!value) return gap(a.not_found_reason?.trim() || "not found in the document");
    if (!a.evidence_quote || !evidenceAppears(a.evidence_quote, text)) {
      return gap(EVIDENCE_NOT_FOUND, a.evidence_quote);
    }
    if (!valueInQuote(value, a.evidence_quote)) return gap(VALUE_NOT_IN_QUOTE, a.evidence_quote);
    return {
      fieldKey: field,
      value: normalizeValue(type, value),
      evidenceQuote: a.evidence_quote,
      gapReason: null,
    };
  });
}
