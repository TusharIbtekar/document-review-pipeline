import type { Claim } from "@drp/db";
import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { cannedModel } from "./canned-model.js";
import { chooseExtractor, ExtractionError, realExtractor } from "./extract.js";

const fixture = (name: string) => readFile(new URL(`../../../fixtures/documents/${name}`, import.meta.url));
const claimFor = async (name: string): Promise<Claim> => ({
  versionId: 1,
  documentId: "d",
  documentType: "invoice",
  token: "t",
  attempt: 1,
  pdf: await fixture(name),
});
const signal = () => new AbortController().signal;

describe("fake mode: the real pipeline with the label-matching stand-in", () => {
  test("on invoice v1, labelled fields are found and checked; vendor name and total are gaps", async () => {
    const result = await realExtractor(cannedModel(0))(await claimFor("invoice-001.pdf"), signal());
    const byField = Object.fromEntries(result.values.map((v) => [v.fieldKey, v]));

    expect(byField.invoice_number).toMatchObject({ value: "INV-2025-0847", evidenceQuote: "Invoice Number: INV-2025-0847" });
    expect(byField.issue_date).toMatchObject({ value: "2025-09-14", evidenceQuote: "Issue Date: 2025-09-14" });
    expect(byField.due_date).toMatchObject({ value: "2025-10-14", evidenceQuote: "Due Date: 2025-10-14" });
    expect(byField.vendor_name).toMatchObject({ value: null, gapReason: expect.stringMatching(/vendor name/) as string });
    expect(byField.total_amount).toMatchObject({ value: null, gapReason: expect.stringMatching(/total amount/) as string });
    expect(result.parsedText).toContain("Total Due: $5,230.29");
    expect(result.prompt).toContain("claude-haiku-5-5");
    expect(JSON.parse(result.rawResponse!)).toMatchObject({ stop_reason: "tool_use" });
  });

  test("on invoice v2, the due date the stand-in finds is the revised one", async () => {
    const result = await realExtractor(cannedModel(0))(await claimFor("invoice-001.v2.pdf"), signal());
    expect(result.values.find((v) => v.fieldKey === "due_date")).toMatchObject({ value: "2025-11-13" });
  });

  test("FAKE_LLM_FAIL fails like a real model error: wrapped, with the prompt kept for the run log", async () => {
    const run = realExtractor(cannedModel(0, { fail: true }))(await claimFor("invoice-001.pdf"), signal());
    await expect(run).rejects.toThrow("LLM extraction failed: fake model failure (FAKE_LLM_FAIL=1)");
    const err = await run.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionError);
    expect((err as ExtractionError).prompt).toContain("Invoice Number: INV-2025-0847");
  });

  test("the delay honors the abort signal", async () => {
    const abort = new AbortController();
    const run = realExtractor(cannedModel(5000))(await claimFor("invoice-001.pdf"), abort.signal);
    const started = Date.now();
    setTimeout(() => abort.abort(), 50);
    await expect(run).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("FAKE_LLM_DELAY_MS", () => {
  test.each(["abc", "-5", "1.5e"])("%j is refused at startup instead of meaning no delay", (raw) => {
    expect(() => chooseExtractor({ FAKE_LLM: "1", FAKE_LLM_DELAY_MS: raw })).toThrow(/FAKE_LLM_DELAY_MS/);
  });

  test.each([undefined, "", "0", "30000"])("%j is accepted", (raw) => {
    expect(() => chooseExtractor({ FAKE_LLM: "1", FAKE_LLM_DELAY_MS: raw })).not.toThrow();
  });
});
