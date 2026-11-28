import { type DocumentType, FIELDS, normalizeWhitespace } from "@drp/core";
import type { Claim, ValueInput } from "@drp/db";
import { setTimeout as sleep } from "node:timers/promises";
import { cannedModel } from "./canned-model.js";
import { anthropicCaller, buildRequest, type CallModel, readAnswer } from "./llm.js";
import { parsePdf } from "./pdf.js";
import { buildValues } from "./values.js";

export interface Extraction {
  parsedText: string | null;
  values: ValueInput[];
  prompt: string | null;
  rawResponse: string | null;
}

export type Extractor = (claim: Claim, signal: AbortSignal) => Promise<Extraction>;

export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly prompt: string | null = null,
    readonly rawResponse: string | null = null,
  ) {
    super(message);
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function realExtractor(callModel: CallModel): Extractor {
  return async (claim, signal) => {
    const text = await parsePdf(claim.pdf).catch((err: unknown) => {
      throw new ExtractionError(`could not parse the PDF: ${errorText(err)}`);
    });
    if (normalizeWhitespace(text) === "") throw new ExtractionError("PDF contains no extractable text");

    const fields = FIELDS[claim.documentType as DocumentType];
    const request = buildRequest(claim.documentType, fields, text);
    const prompt = JSON.stringify(request);
    let rawResponse: string | null = null;
    try {
      const response = await callModel(request, signal);
      rawResponse = JSON.stringify(response);
      return { parsedText: text, values: buildValues(fields, readAnswer(response), text), prompt, rawResponse };
    } catch (err) {
      throw new ExtractionError(`LLM extraction failed: ${errorText(err)}`, prompt, rawResponse);
    }
  };
}

// Test double for the recovery and save tests: skips the whole pipeline, so dummy PDF bytes are enough.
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

function fakeDelayMs(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 1000;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`FAKE_LLM_DELAY_MS must be a non-negative number of milliseconds, got ${JSON.stringify(raw)}`);
  }
  return ms;
}

export function chooseExtractor(env: NodeJS.ProcessEnv): Extractor {
  if (env.FAKE_LLM === "1") {
    return realExtractor(cannedModel(fakeDelayMs(env.FAKE_LLM_DELAY_MS), { fail: env.FAKE_LLM_FAIL === "1" }));
  }
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) return () => Promise.reject(new ExtractionError("ANTHROPIC_API_KEY is not set"));
  return realExtractor(anthropicCaller(apiKey));
}
