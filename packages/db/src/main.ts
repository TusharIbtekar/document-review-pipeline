import { fileURLToPath } from "node:url";
import { connect, runMigrations } from "./client.js";
import { seed } from "./seed.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

await runMigrations(url);
console.log("migrations applied");

const db = connect(url);
try {
  const fixturesDir =
    process.env.FIXTURES_DIR ?? fileURLToPath(new URL("../../../fixtures", import.meta.url));
  const inserted = await seed(db, fixturesDir);
  console.log(`seed: ${inserted} new document versions`);
} finally {
  await db.$client.end();
}
