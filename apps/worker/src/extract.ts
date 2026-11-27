import { type DocumentType, FIELDS } from "@drp/core";
import type { Claim, ValueInput } from "@drp/db";
import { setTimeout as sleep } from "node:timers/promises";

export interface Extraction {
  parsedText: string | null;
  values: ValueInput[];
  prompt: string | null;
  rawResponse: string | null;
}

export type Extractor = (claim: Claim, signal: AbortSignal) => Promise<Extraction>;

export function fakeExtractor(delayMs: number, opts: { fail?: boolean } = {}): Extractor {
  return async (claim, signal) => {
    await sleep(delayMs, undefined, { signal });
    if (opts.fail) throw new Error("fake LLM failure (FAKE_LLM_FAIL=1)");
    return {
      parsedText: null,
      prompt: null,
      rawResponse: null,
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
