import { type DocumentType, FIELDS } from "@drp/core";
import type { Claim, ValueInput } from "@drp/db";
import { setTimeout as sleep } from "node:timers/promises";

export type Extractor = (
  claim: Claim,
) => Promise<{ parsedText: string | null; values: ValueInput[] }>;

export function fakeExtractor(delayMs: number): Extractor {
  return async (claim) => {
    await sleep(delayMs);
    return {
      parsedText: null,
      values: FIELDS[claim.documentType as DocumentType].map((f) => ({
        fieldKey: f.field,
        value: `fake ${f.field}`,
        evidenceQuote: "fake",
        gapReason: null,
      })),
    };
  };
}

export const notImplementedExtractor: Extractor = () =>
  Promise.reject(new Error("real extractor not implemented yet; set FAKE_LLM=1"));
