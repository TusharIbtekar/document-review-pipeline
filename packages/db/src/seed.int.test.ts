import { sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, runMigrations, type Db } from "./client.js";
import { seed } from "./seed.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";

const fixturesDir = fileURLToPath(new URL("../../../fixtures", import.meta.url));
let url: string;
let db: Db;

beforeAll(async () => {
  url = await prepareTestDatabase();
  db = connect(url);
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

test("migrate and seed twice gives 3 documents, each at version 1 only", async () => {
  await runMigrations(url);
  expect(await seed(db, fixturesDir)).toBe(3);
  await runMigrations(url);
  expect(await seed(db, fixturesDir)).toBe(0);

  const docs = await db.execute(sql`select id from documents order by id`);
  expect(docs.map((r) => r.id)).toEqual(["doc-invoice-001", "doc-lease-001", "doc-report-001"]);

  const versions = await db.execute(sql`
    select version_number, status from document_versions order by document_id`);
  expect(versions).toEqual([
    { version_number: 1, status: "queued" },
    { version_number: 1, status: "queued" },
    { version_number: 1, status: "queued" },
  ]);
});

test("the seeded invoice is the v1 PDF, not the revised one", async () => {
  await seed(db, fixturesDir);
  const [row] = await db.execute<{ pdf_bytes: Buffer }>(sql`
    select pdf_bytes from document_versions where document_id = 'doc-invoice-001'`);
  const v1 = await readFile(`${fixturesDir}/documents/invoice-001.pdf`);
  expect(Buffer.compare(row!.pdf_bytes, v1)).toBe(0);
});
