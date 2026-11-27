import { sql } from "drizzle-orm";
import { connect, type Db, runMigrations } from "./client.js";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://drp@localhost:5432/drp_test";

export async function prepareTestDatabase(): Promise<string> {
  const target = new URL(TEST_DATABASE_URL);
  const name = target.pathname.slice(1);
  const admin = new URL(TEST_DATABASE_URL);
  admin.pathname = "/postgres";

  const db = connect(admin.toString(), { max: 1 });
  try {
    const rows = await db.execute(sql`select 1 from pg_database where datname = ${name}`);
    if (rows.length === 0) await db.execute(sql.raw(`create database "${name}"`));
  } finally {
    await db.$client.end();
  }
  await runMigrations(TEST_DATABASE_URL);
  return TEST_DATABASE_URL;
}

export async function resetTestDatabase(db: Db): Promise<void> {
  await db.execute(sql`
    truncate reviews, extracted_values, extraction_runs, document_versions, documents
    restart identity cascade`);
}
