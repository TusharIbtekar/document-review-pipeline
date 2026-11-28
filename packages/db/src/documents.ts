import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Db } from "./client.js";
import { currentReviewJoin, type Progress, progressByDocument, type ReviewView } from "./reviews.js";

export interface VersionSummary {
  id: number;
  number: number;
  status: "queued" | "extracting" | "extracted" | "failed";
  lastError: string | null;
  stalled: boolean;
}

export interface ValueView {
  id: number;
  fieldKey: string;
  value: string | null;
  evidenceQuote: string | null;
  gapReason: string | null;
  review: ReviewView | null;
  changed: boolean;
  previous: {
    versionNumber: number;
    value: string | null;
    evidenceQuote: string | null;
    gapReason: string | null;
    review: ReviewView | null;
  } | null;
}

export interface DocumentView {
  id: string;
  type: string;
  title: string;
  currentVersion: VersionSummary;
  versions: VersionSummary[];
  values: { versionNumber: number; text: string | null; items: ValueView[] } | null;
}

function toReview(
  id: number | null,
  action: ReviewView["action"] | null,
  correctedValue: string | null,
  note: string | null,
  origin: ReviewView["origin"] | null,
  createdAt: string | null,
): ReviewView | null {
  if (id === null) return null;
  return {
    id: Number(id),
    action: action!,
    correctedValue,
    note,
    origin: origin!,
    createdAt: new Date(createdAt!).toISOString(),
  };
}

// Extracting with an expired lease: its worker died and the sweeper hasn't handed it to another yet.
const STALLED = {
  v: sql`(v.status = 'extracting' and v.lease_expires_at < now())`,
  bare: sql`(status = 'extracting' and lease_expires_at < now())`,
};

export async function createDocument(
  db: Db,
  input: { type: string; title: string; pdf: Buffer },
): Promise<{ documentId: string; versionId: number; versionNumber: number }> {
  const documentId = `doc-${randomUUID()}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      insert into documents (id, type, title) values (${documentId}, ${input.type}, ${input.title})`);
    const [row] = await tx.execute<{ id: number }>(sql`
      insert into document_versions (document_id, version_number, pdf_bytes)
      values (${documentId}, 1, ${input.pdf})
      returning id`);
    return { documentId, versionId: Number(row!.id), versionNumber: 1 };
  });
}

export async function listDocuments(
  db: Db,
): Promise<
  { id: string; type: string; title: string; currentVersion: VersionSummary; progress: Progress }[]
> {
  const rows = await db.execute<{
    id: string;
    type: string;
    title: string;
    version_id: number;
    version_number: number;
    status: VersionSummary["status"];
    last_error: string | null;
    stalled: boolean;
  }>(sql`
    select d.id, d.type, d.title,
           v.id as version_id, v.version_number, v.status, v.last_error,
           ${STALLED.v} as stalled
    from documents d
    join lateral (
      select * from document_versions where document_id = d.id
      order by version_number desc limit 1
    ) v on true
    order by d.created_at, d.id`);
  const progress = await progressByDocument(db);
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    currentVersion: {
      id: Number(r.version_id),
      number: r.version_number,
      status: r.status,
      lastError: r.last_error,
      stalled: r.stalled,
    },
    progress: progress.get(r.id)!,
  }));
}

export async function getDocument(
  db: Db,
  id: string,
  versionNumber?: number,
): Promise<DocumentView | null> {
  const [doc] = await db.execute<{ id: string; type: string; title: string }>(sql`
    select id, type, title from documents where id = ${id}`);
  if (!doc) return null;

  const versions = (
    await db.execute<{
      id: number;
      number: number;
      status: VersionSummary["status"];
      last_error: string | null;
      stalled: boolean;
    }>(sql`
      select id, version_number as number, status, last_error, ${STALLED.bare} as stalled
      from document_versions where document_id = ${id} order by version_number`)
  ).map((v) => ({
    id: Number(v.id),
    number: v.number,
    status: v.status,
    lastError: v.last_error,
    stalled: v.stalled,
  }));

  const source =
    versionNumber === undefined
      ? versions.findLast((v) => v.status === "extracted")
      : versions.find((v) => v.number === versionNumber);

  let values: DocumentView["values"] = null;
  if (source) {
    const [version] = await db.execute<{ parsed_text: string | null }>(sql`
      select parsed_text from document_versions where id = ${source.id}`);
    const items = await db.execute<{
      id: number;
      field_key: string;
      value: string | null;
      evidence_quote: string | null;
      gap_reason: string | null;
      review_id: number | null;
      action: ReviewView["action"] | null;
      corrected_value: string | null;
      note: string | null;
      origin: ReviewView["origin"] | null;
      review_created_at: string | null;
      changed: boolean;
      prev_version_number: number | null;
      prev_value: string | null;
      prev_evidence_quote: string | null;
      prev_gap_reason: string | null;
      prev_review_id: number | null;
      prev_action: ReviewView["action"] | null;
      prev_corrected_value: string | null;
      prev_note: string | null;
      prev_origin: ReviewView["origin"] | null;
      prev_review_created_at: string | null;
    }>(sql`
      select ev.id, ev.field_key, ev.value, ev.evidence_quote, ev.gap_reason, ev.changed,
             r.id as review_id, r.action, r.corrected_value, r.note, r.origin,
             r.created_at as review_created_at,
             pv_version.version_number as prev_version_number,
             pv.value as prev_value, pv.evidence_quote as prev_evidence_quote, pv.gap_reason as prev_gap_reason,
             pr.id as prev_review_id, pr.action as prev_action, pr.corrected_value as prev_corrected_value,
             pr.note as prev_note, pr.origin as prev_origin, pr.created_at as prev_review_created_at
      from extracted_values ev
      ${currentReviewJoin}
      left join extracted_values pv on pv.id = ev.previous_value_id
      left join document_versions pv_version on pv_version.id = pv.version_id
      left join lateral (
        select id, action, corrected_value, note, origin, created_at from reviews
        where value_id = pv.id
        order by created_at desc, id desc
        limit 1
      ) pr on true
      where ev.version_id = ${source.id} order by ev.id`);
    values = {
      versionNumber: source.number,
      text: version!.parsed_text,
      items: items.map((r) => ({
        id: Number(r.id),
        fieldKey: r.field_key,
        value: r.value,
        evidenceQuote: r.evidence_quote,
        gapReason: r.gap_reason,
        review: toReview(r.review_id, r.action, r.corrected_value, r.note, r.origin, r.review_created_at),
        changed: r.changed,
        previous:
          r.prev_version_number === null
            ? null
            : {
                versionNumber: r.prev_version_number,
                value: r.prev_value,
                evidenceQuote: r.prev_evidence_quote,
                gapReason: r.prev_gap_reason,
                review: toReview(
                  r.prev_review_id,
                  r.prev_action,
                  r.prev_corrected_value,
                  r.prev_note,
                  r.prev_origin,
                  r.prev_review_created_at,
                ),
              },
      })),
    };
  }

  return {
    ...doc,
    currentVersion: versions[versions.length - 1]!,
    versions,
    values,
  };
}
