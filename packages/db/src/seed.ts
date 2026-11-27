import { sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "./client.js";

interface Manifest {
  id: string;
  type: string;
  title: string;
  versions: { version: number; file: string }[];
}

export async function seed(db: Db, fixturesDir: string): Promise<number> {
  const manifest = JSON.parse(
    await readFile(join(fixturesDir, "documents.json"), "utf8"),
  ) as Manifest[];

  let inserted = 0;
  await db.transaction(async (tx) => {
    for (const doc of manifest) {
      const v1 = doc.versions.find((v) => v.version === 1);
      if (!v1) throw new Error(`fixture ${doc.id} has no version 1`);
      const pdf = await readFile(join(fixturesDir, v1.file));

      await tx.execute(sql`
        insert into documents (id, type, title)
        values (${doc.id}, ${doc.type}, ${doc.title})
        on conflict (id) do nothing`);
      const rows = await tx.execute(sql`
        insert into document_versions (document_id, version_number, pdf_bytes)
        values (${doc.id}, 1, ${pdf})
        on conflict (document_id, version_number) do nothing
        returning id`);
      inserted += rows.length;
    }
  });
  return inserted;
}
