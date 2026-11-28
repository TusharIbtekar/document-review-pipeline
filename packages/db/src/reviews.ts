import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

export interface ReviewView {
  id: number;
  action: "approve" | "correct";
  correctedValue: string | null;
  note: string | null;
  origin: "reviewer" | "carried_over";
  createdAt: string;
}

export interface Progress {
  versionNumber: number | null;
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
}

export type ReviewInput =
  | { action: "approve"; note: string | null }
  | { action: "correct"; correctedValue: string; note: string | null };

// Joins `r`, the current review (decisions.md section 3) of the value aliased `ev` in the caller's query.
// Highest id, not newest created_at: ids are assigned under the document lock, created_at is each
// transaction's start time, so two concurrent reviews can be saved in one order and timestamped in the other.
export const currentReviewJoin = sql`
  left join lateral (
    select id, action, corrected_value, note, origin, created_at from reviews
    where value_id = ev.id
    order by id desc
    limit 1
  ) r on true`;

export async function addReview(
  db: Db,
  valueId: number,
  input: ReviewInput,
  normalize: (documentType: string, fieldKey: string, raw: string) => { value: string } | { error: string },
): Promise<(ReviewView & { valueId: number }) | "not_found" | "not_newest" | { error: string }> {
  return db.transaction(async (tx) => {
    const [value] = await tx.execute<{
      version_id: number;
      field_key: string;
      document_id: string;
      type: string;
    }>(sql`
      select ev.version_id, ev.field_key, dv.document_id, d.type
      from extracted_values ev
      join document_versions dv on dv.id = ev.version_id
      join documents d on d.id = dv.document_id
      where ev.id = ${valueId}`);
    if (!value) return "not_found";

    await tx.execute(sql`select 1 from documents where id = ${value.document_id} for update`);
    const [newest] = await tx.execute<{ id: number }>(sql`
      select id from document_versions
      where document_id = ${value.document_id} and status = 'extracted'
      order by version_number desc limit 1`);
    if (Number(newest?.id) !== Number(value.version_id)) return "not_newest";

    let correctedValue: string | null = null;
    if (input.action === "correct") {
      const parsed = normalize(value.type, value.field_key, input.correctedValue);
      if ("error" in parsed) return parsed;
      correctedValue = parsed.value;
    }
    const [row] = await tx.execute<{ id: number; created_at: string }>(sql`
      insert into reviews (value_id, action, corrected_value, note, origin)
      values (${valueId}, ${input.action}, ${correctedValue}, ${input.note}, 'reviewer')
      returning id, created_at`);
    return {
      id: Number(row!.id),
      valueId,
      action: input.action,
      correctedValue,
      note: input.note,
      origin: "reviewer",
      createdAt: new Date(row!.created_at).toISOString(),
    };
  });
}

export async function progressByDocument(db: Db, documentId?: string): Promise<Map<string, Progress>> {
  const rows = await db.execute<{
    id: string;
    version_number: number | null;
    total: number;
    pending: number;
    approved: number;
    corrected: number;
    carried_over: number;
  }>(sql`
    select d.id, v.version_number,
           count(ev.id)::int as total,
           count(ev.id) filter (where r.id is null)::int as pending,
           count(r.id) filter (where r.origin = 'reviewer' and r.action = 'approve')::int as approved,
           count(r.id) filter (where r.origin = 'reviewer' and r.action = 'correct')::int as corrected,
           count(r.id) filter (where r.origin = 'carried_over')::int as carried_over
    from documents d
    left join lateral (
      select id, version_number from document_versions
      where document_id = d.id and status = 'extracted'
      order by version_number desc limit 1
    ) v on true
    left join extracted_values ev on ev.version_id = v.id
    ${currentReviewJoin}
    ${documentId === undefined ? sql`` : sql`where d.id = ${documentId}`}
    group by d.id, v.version_number`);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        versionNumber: r.version_number,
        total: r.total,
        pending: r.pending,
        approved: r.approved,
        corrected: r.corrected,
        carriedOver: r.carried_over,
      },
    ]),
  );
}

export async function getProgress(db: Db, documentId: string): Promise<Progress | null> {
  return (await progressByDocument(db, documentId)).get(documentId) ?? null;
}
