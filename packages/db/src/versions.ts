import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

export const LEASE_SECONDS = 60;

export interface Claim {
  versionId: number;
  documentId: string;
  documentType: string;
  token: string;
  attempt: number;
  pdf: Buffer;
}

export interface ValueInput {
  fieldKey: string;
  value: string | null;
  evidenceQuote: string | null;
  gapReason: string | null;
}

export async function claimVersion(db: Db, versionId: number): Promise<Claim | null> {
  const [row] = await db.execute<{
    id: number;
    document_id: string;
    type: string;
    claim_token: string;
    attempts: number;
    pdf_bytes: Buffer;
  }>(sql`
    update document_versions v
    set status = 'extracting',
        attempts = v.attempts + 1,
        claim_token = gen_random_uuid(),
        lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS}),
        last_error = null
    from documents d
    where v.id = ${versionId}
      and d.id = v.document_id
      and (v.status = 'queued' or (v.status = 'extracting' and v.lease_expires_at < now()))
      and not exists (
        select 1 from document_versions e
        where e.document_id = v.document_id
          and e.version_number < v.version_number
          and e.status in ('queued', 'extracting'))
    returning v.id, v.document_id, d.type, v.claim_token, v.attempts, v.pdf_bytes`);
  if (!row) return null;
  return {
    versionId: Number(row.id),
    documentId: row.document_id,
    documentType: row.type,
    token: row.claim_token,
    attempt: row.attempts,
    pdf: row.pdf_bytes,
  };
}

export async function completeVersion(
  db: Db,
  claim: Claim,
  result: { parsedText: string | null; values: ValueInput[] },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from documents where id = ${claim.documentId} for update`);
    const updated = await tx.execute(sql`
      update document_versions
      set status = 'extracted', parsed_text = ${result.parsedText}, lease_expires_at = null
      where id = ${claim.versionId} and claim_token = ${claim.token} and status = 'extracting'
      returning id`);
    if (updated.length === 0) return false;

    if (result.values.length > 0) {
      const rows = result.values.map(
        (v) =>
          sql`(${claim.versionId}, ${v.fieldKey}, ${v.value}, ${v.evidenceQuote}, ${v.gapReason})`,
      );
      await tx.execute(sql`
        insert into extracted_values (version_id, field_key, value, evidence_quote, gap_reason)
        values ${sql.join(rows, sql`, `)}`);
    }
    return true;
  });
}
