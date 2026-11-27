import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { parsePdf } from "./pdf.js";

const fixture = (name: string) => readFile(new URL(`../../../fixtures/documents/${name}`, import.meta.url));

const EMPTY_PDF = Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj
trailer << /Root 1 0 R >>
%%EOF`);

test.each([
  ["invoice-001.pdf", "Invoice Number: INV-2025-0847"],
  ["invoice-001.v2.pdf", "Due Date: 2025-11-13"],
  ["lease-excerpt-001.pdf", "monthly rent of $2,350.00"],
  ["market-report-excerpt-001.pdf", "vacancy rate declined to 4.2%"],
])("%s parses to text containing %j", async (name, expected) => {
  expect(await parsePdf(await fixture(name))).toContain(expected);
});

test("a PDF with no text parses to empty text", async () => {
  expect((await parsePdf(EMPTY_PDF)).trim()).toBe("");
});
