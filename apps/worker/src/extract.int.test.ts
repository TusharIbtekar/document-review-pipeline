import Anthropic from "@anthropic-ai/sdk";
import { connect, createDocument, type Db, getDocument } from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { chooseExtractor, realExtractor } from "./extract.js";
import type { CallModel } from "./llm.js";
import { processVersion } from "./process.js";
import { EVIDENCE_NOT_FOUND } from "./values.js";

const invoicePdf = await readFile(new URL("../../../fixtures/documents/invoice-001.pdf", import.meta.url));
const EMPTY_PDF = Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj
trailer << /Root 1 0 R >>
%%EOF`);

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const field = (value: string | null, evidence_quote: string | null, not_found_reason: string | null = null) => ({
  value,
  evidence_quote,
  not_found_reason,
});

const answering =
  (input: Record<string, unknown>): CallModel =>
  () =>
    Promise.resolve({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      content: [{ type: "tool_use", id: "t", name: "record_fields", input, caller: { type: "direct" } }],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    } as Anthropic.Message);

const runs = (versionId: number) =>
  db.$client<{ prompt: string | null; raw_response: string | null; error: string | null }[]>`
    select prompt, raw_response, error from extraction_runs where version_id = ${versionId} order by id`;
const parsedText = async (versionId: number) =>
  (await db.$client<{ parsed_text: string | null }[]>`
    select parsed_text from document_versions where id = ${versionId}`)[0]!.parsed_text;

test("real pipeline with a stubbed model: text stored, evidence checked, gaps kept, prompt and response logged", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf: invoicePdf });
  const extract = realExtractor(
    answering({
      invoice_number: field("INV-2025-0847", "Invoice Number: INV-2025-0847"),
      issue_date: field("2025-09-14", "Issue Date: 2025-09-14"),
      due_date: field("2025-10-14", "Payment due fourteenth of October"),
      vendor_name: field("MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
      total_amount: field(null, null, "the total is not legible"),
    }),
  );

  expect(await processVersion({ db, extract }, versionId)).toBe("extracted");

  const items = (await getDocument(db, documentId))!.values!.items;
  expect(items.map((v) => [v.fieldKey, v.value, v.gapReason])).toEqual([
    ["invoice_number", "INV-2025-0847", null],
    ["issue_date", "2025-09-14", null],
    ["due_date", null, EVIDENCE_NOT_FOUND],
    ["vendor_name", "MERIDIAN OFFICE SUPPLIES LLC", null],
    ["total_amount", null, "the total is not legible"],
  ]);
  expect(await parsedText(versionId)).toContain("Total Due: $5,230.29");

  const [run] = await runs(versionId);
  expect(run!.error).toBeNull();
  expect(run!.prompt).toContain("INV-2025-0847");
  expect(run!.prompt).toContain("claude-haiku-5-5");
  expect(JSON.parse(run!.raw_response!)).toMatchObject({ id: "msg_test" });
});

test.each([
  ["a PDF with no text", EMPTY_PDF, answering({}), /^PDF contains no extractable text$/, false],
  [
    "an LLM API error",
    invoicePdf,
    () => Promise.reject(new Error("529 overloaded")),
    /^LLM extraction failed: 529 overloaded$/,
    true,
  ],
  [
    "an LLM timeout",
    invoicePdf,
    () => Promise.reject(new Anthropic.APIConnectionTimeoutError()),
    /^LLM extraction failed: .*timed out/i,
    true,
  ],
  ["a refusal", invoicePdf, answering({}), null, true],
])("%s leaves the version failed with a reason and a logged run", async (_, pdf, callModel, reason, prompted) => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const model: CallModel =
    reason === null
      ? (req, signal) =>
          callModel(req, signal).then((m) => ({ ...m, stop_reason: "refusal" as const, content: [] }))
      : callModel;

  expect(await processVersion({ db, extract: realExtractor(model) }, versionId)).toBe("failed");

  const doc = (await getDocument(db, documentId))!;
  expect(doc.currentVersion.status).toBe("failed");
  expect(doc.currentVersion.lastError).toMatch(reason ?? /refused/);
  expect(doc.values).toBeNull();
  const [run] = await runs(versionId);
  expect(run!.error).toBe(doc.currentVersion.lastError);
  expect(run!.prompt !== null).toBe(prompted);
});

test("no API key and no FAKE_LLM: failed with a clear reason, never the fake extractor", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf: invoicePdf });
  const extract = chooseExtractor({ FAKE_LLM_DELAY_MS: "0" });

  expect(await processVersion({ db, extract }, versionId)).toBe("failed");
  const doc = (await getDocument(db, documentId))!;
  expect(doc.currentVersion).toMatchObject({ status: "failed", lastError: "ANTHROPIC_API_KEY is not set" });
  expect(doc.values).toBeNull();
});
