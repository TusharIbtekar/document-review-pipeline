import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

export function connect(url: string, opts: { max?: number } = {}) {
  return drizzle(postgres(url, { ...opts, onnotice: () => {} }));
}

export type Db = ReturnType<typeof connect>;

export async function runMigrations(url: string): Promise<void> {
  const db = connect(url, { max: 1 });
  try {
    await migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
  } finally {
    await db.$client.end();
  }
}
