import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, type Db } from "./client.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(async () => {
  await resetTestDatabase(db);
  await db.execute(sql`insert into documents (id, type, title) values ('d1', 'invoice', 'Doc')`);
  await db.execute(sql`
    insert into document_versions (document_id, version_number, pdf_bytes)
    values ('d1', 1, '\\x00'::bytea)`);
});
afterAll(() => db.$client.end());

async function pgError(query: SQL): Promise<{ code: string; constraint: string }> {
  try {
    await db.execute(query);
  } catch (e) {
    const cause = (e as { cause?: { code: string; constraint_name: string } }).cause;
    return { code: cause?.code ?? "", constraint: cause?.constraint_name ?? "" };
  }
  throw new Error("query succeeded");
}

const value = (fields: SQL) => sql`
  insert into extracted_values (version_id, field_key, value, evidence_quote, gap_reason)
  values (1, ${fields})`;

test("a second version 1 of the same document is rejected", async () => {
  expect(
    await pgError(sql`
      insert into document_versions (document_id, version_number, pdf_bytes)
      values ('d1', 1, '\\x00'::bytea)`),
  ).toEqual({ code: "23505", constraint: "document_versions_document_version_unique" });
});

test("a second value for the same field of a version is rejected", async () => {
  await db.execute(value(sql`'total_amount', '5230.29', 'Total Due: $5,230.29', null`));
  expect(await pgError(value(sql`'total_amount', '1.00', 'x', null`))).toEqual({
    code: "23505",
    constraint: "extracted_values_version_field_unique",
  });
});

test("a value is either present with evidence or a gap with a reason", async () => {
  expect(await pgError(value(sql`'a', null, null, null`))).toMatchObject({
    constraint: "extracted_values_gap_check",
  });
  expect(await pgError(value(sql`'b', '1', 'q', 'reason'`))).toMatchObject({
    constraint: "extracted_values_gap_check",
  });
  expect(await pgError(value(sql`'c', '1', null, null`))).toMatchObject({
    constraint: "extracted_values_evidence_check",
  });
});

test("a correction needs a value and a carried-over review needs its source", async () => {
  await db.execute(value(sql`'total_amount', '5230.29', 'Total Due: $5,230.29', null`));
  expect(
    await pgError(sql`
      insert into reviews (value_id, action, origin) values (1, 'correct', 'reviewer')`),
  ).toMatchObject({ constraint: "reviews_corrected_value_check" });
  expect(
    await pgError(sql`
      insert into reviews (value_id, action, origin) values (1, 'approve', 'carried_over')`),
  ).toMatchObject({ constraint: "reviews_source_review_check" });
});

test("status outside the four states is rejected", async () => {
  expect(
    await pgError(sql`update document_versions set status = 'done' where id = 1`),
  ).toMatchObject({ code: "23514", constraint: "document_versions_status_check" });
});

test("in-flight versions have a partial index for the sweep", async () => {
  const [index] = await db.execute<{ indexdef: string }>(sql`
    select indexdef from pg_indexes where indexname = 'document_versions_in_flight_idx'`);
  expect(index?.indexdef).toMatch(/\(status, lease_expires_at\) WHERE \(?status = ANY/);
});
