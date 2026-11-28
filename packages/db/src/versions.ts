import { compareField, type DocumentType, FIELDS } from "@drp/core";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

export const LEASE_SECONDS = 30;
export const MAX_ATTEMPTS = 3;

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
      and (v.status = 'queued'
        or (v.status = 'extracting' and v.lease_expires_at < now() and v.attempts < ${MAX_ATTEMPTS}))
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
    const [updated] = await tx.execute<{ version_number: number }>(sql`
      update document_versions
      set status = 'extracted', parsed_text = ${result.parsedText}, lease_expires_at = null
      where id = ${claim.versionId} and claim_token = ${claim.token} and status = 'extracting'
      returning version_number`);
    if (!updated) return false;
    if (result.values.length === 0) return true;

    const previous = new Map(
      (
        await tx.execute<PreviousValue>(sql`
          select ev.id, ev.field_key, ev.value, ev.evidence_quote, r.id as review_id
          from extracted_values ev
          left join lateral (
            select id from reviews where value_id = ev.id
            order by id desc limit 1
          ) r on true
          where ev.version_id = (
            select id from document_versions
            where document_id = ${claim.documentId}
              and version_number < ${updated.version_number}
              and status = 'extracted'
            order by version_number desc limit 1)`)
      ).map((p) => [p.field_key, p]),
    );

    const fields = FIELDS[claim.documentType as DocumentType] ?? [];
    const planned = result.values.map((v) => {
      const prev = previous.get(v.fieldKey);
      const type = fields.find((f) => f.field === v.fieldKey)?.type ?? "string";
      const cmp = prev
        ? compareField(type, { value: prev.value, evidenceQuote: prev.evidence_quote }, v, result.parsedText ?? "")
        : { changed: false, canCarry: false };
      return { v, prev, cmp };
    });

    const inserted = await tx.execute<{ id: number; field_key: string }>(sql`
      insert into extracted_values
        (version_id, field_key, value, evidence_quote, gap_reason, previous_value_id, changed)
      values ${sql.join(
        planned.map(
          ({ v, prev, cmp }) =>
            sql`(${claim.versionId}, ${v.fieldKey}, ${v.value}, ${v.evidenceQuote}, ${v.gapReason},
                 ${prev?.id ?? null}, ${cmp.changed})`,
        ),
        sql`, `,
      )}
      returning id, field_key`);

    const newIds = new Map(inserted.map((r) => [r.field_key, Number(r.id)]));
    for (const { v, prev, cmp } of planned) {
      if (!cmp.canCarry || prev?.review_id == null) continue;
      await tx.execute(sql`
        insert into reviews (value_id, action, corrected_value, note, origin, source_review_id)
        select ${newIds.get(v.fieldKey)}, action, corrected_value, note, 'carried_over', id
        from reviews where id = ${prev.review_id}`);
    }
    return true;
  });
}

type PreviousValue = {
  id: number;
  field_key: string;
  value: string | null;
  evidence_quote: string | null;
  review_id: number | null;
};

export async function createVersion(
  db: Db,
  documentId: string,
  pdf: Buffer,
): Promise<{ documentId: string; versionId: number; versionNumber: number } | null> {
  return db.transaction(async (tx) => {
    const [doc] = await tx.execute(sql`select id from documents where id = ${documentId} for update`);
    if (!doc) return null;
    const [row] = await tx.execute<{ id: number; version_number: number }>(sql`
      insert into document_versions (document_id, version_number, pdf_bytes)
      select ${documentId}, coalesce(max(version_number), 0) + 1, ${pdf}
      from document_versions where document_id = ${documentId}
      returning id, version_number`);
    return { documentId, versionId: Number(row!.id), versionNumber: row!.version_number };
  });
}

export async function extendLease(db: Db, claim: Claim): Promise<boolean> {
  const rows = await db.execute(sql`
    update document_versions
    set lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS})
    where id = ${claim.versionId} and claim_token = ${claim.token} and status = 'extracting'
    returning id`);
  return rows.length > 0;
}

// A deliberate hand-back (worker shutdown), not a crash, so the attempt it used is refunded.
export async function releaseVersion(db: Db, claim: Claim): Promise<boolean> {
  const rows = await db.execute(sql`
    update document_versions
    set status = 'queued', claim_token = null, lease_expires_at = null,
        attempts = greatest(attempts - 1, 0)
    where id = ${claim.versionId} and claim_token = ${claim.token} and status = 'extracting'
    returning id`);
  return rows.length > 0;
}

export async function failVersion(db: Db, claim: Claim, error: string): Promise<boolean> {
  const rows = await db.execute(sql`
    update document_versions
    set status = 'failed', last_error = ${error}, lease_expires_at = null
    where id = ${claim.versionId} and claim_token = ${claim.token} and status = 'extracting'
    returning id`);
  return rows.length > 0;
}

export async function recordRun(
  db: Db,
  run: {
    versionId: number;
    attempt: number;
    prompt: string | null;
    rawResponse: string | null;
    error: string | null;
  },
): Promise<void> {
  await db.execute(sql`
    insert into extraction_runs (version_id, attempt, prompt, raw_response, error)
    values (${run.versionId}, ${run.attempt}, ${run.prompt}, ${run.rawResponse}, ${run.error})`);
}

export interface Stranded {
  id: number;
  attempts: number;
  expired: boolean;
}

export async function sweepStranded(db: Db): Promise<{ failed: number[]; stranded: Stranded[] }> {
  const failed = await db.execute<{ id: number }>(sql`
    update document_versions
    set status = 'failed',
        last_error = ${`extraction did not finish after ${MAX_ATTEMPTS} attempts (the worker crashed or was killed)`},
        lease_expires_at = null
    where status = 'extracting' and lease_expires_at < now() and attempts >= ${MAX_ATTEMPTS}
    returning id`);
  // A queued version behind a busy earlier one is skipped: it is enqueued when that one settles.
  const stranded = await db.execute<{ id: number; attempts: number; expired: boolean }>(sql`
    select v.id, v.attempts, v.status = 'extracting' as expired
    from document_versions v
    where (v.status = 'extracting' and v.lease_expires_at < now())
       or (v.status = 'queued' and not exists (
             select 1 from document_versions e
             where e.document_id = v.document_id
               and e.version_number < v.version_number
               and e.status in ('queued', 'extracting')))
    order by v.id`);
  return {
    failed: failed.map((r) => Number(r.id)),
    stranded: stranded.map((r) => ({ id: Number(r.id), attempts: r.attempts, expired: r.expired })),
  };
}

export async function retryVersion(
  db: Db,
  versionId: number,
): Promise<"queued" | "not_found" | "not_failed" | "not_newest"> {
  return db.transaction(async (tx) => {
    const [v] = await tx.execute<{ document_id: string }>(sql`
      select document_id from document_versions where id = ${versionId}`);
    if (!v) return "not_found";
    await tx.execute(sql`select 1 from documents where id = ${v.document_id} for update`);
    const [row] = await tx.execute<{ status: string; newer: boolean }>(sql`
      select v.status,
             exists (select 1 from document_versions n
                     where n.document_id = v.document_id and n.version_number > v.version_number) as newer
      from document_versions v where v.id = ${versionId}`);
    if (row!.status !== "failed") return "not_failed";
    if (row!.newer) return "not_newest";
    await tx.execute(sql`
      update document_versions
      set status = 'queued', attempts = 0, last_error = null, claim_token = null, lease_expires_at = null
      where id = ${versionId}`);
    return "queued";
  });
}

export interface RunView {
  id: number;
  attempt: number;
  createdAt: string;
  error: string | null;
  prompt: string | null;
  rawResponse: string | null;
}

export async function listRuns(db: Db, versionId: number): Promise<RunView[] | null> {
  const [version] = await db.execute(sql`select 1 from document_versions where id = ${versionId}`);
  if (!version) return null;
  const rows = await db.execute<{
    id: number;
    attempt: number;
    created_at: string;
    error: string | null;
    prompt: string | null;
    raw_response: string | null;
  }>(sql`
    select id, attempt, created_at, error, prompt, raw_response
    from extraction_runs where version_id = ${versionId} order by id`);
  return rows.map((r) => ({
    id: Number(r.id),
    attempt: r.attempt,
    createdAt: new Date(r.created_at).toISOString(),
    error: r.error,
    prompt: r.prompt,
    rawResponse: r.raw_response,
  }));
}

export async function nextQueuedVersion(db: Db, documentId: string): Promise<number | null> {
  const [row] = await db.execute<{ id: number }>(sql`
    select id from document_versions
    where document_id = ${documentId} and status = 'queued'
    order by version_number limit 1`);
  return row ? Number(row.id) : null;
}
