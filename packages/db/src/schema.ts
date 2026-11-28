import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();

export const documents = pgTable(
  "documents",
  {
    id: text().primaryKey(),
    type: text().notNull(),
    title: text().notNull(),
    created_at: createdAt(),
  },
  (t) => [check("documents_type_check", sql`${t.type} in ('invoice', 'lease', 'market_report')`)],
);

export const documentVersions = pgTable(
  "document_versions",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    document_id: text()
      .notNull()
      .references(() => documents.id),
    version_number: integer().notNull(),
    pdf_bytes: bytea().notNull(),
    parsed_text: text(),
    status: text().notNull().default("queued"),
    attempts: integer().notNull().default(0),
    last_error: text(),
    lease_expires_at: timestamp({ withTimezone: true }),
    claim_token: uuid(),
    created_at: createdAt(),
  },
  (t) => [
    unique("document_versions_document_version_unique").on(t.document_id, t.version_number),
    check(
      "document_versions_status_check",
      sql`${t.status} in ('queued', 'extracting', 'extracted', 'failed')`,
    ),
    check("document_versions_version_number_check", sql`${t.version_number} >= 1`),
    // Only in-flight rows: what the sweep and the next-version lookup read, and small however many versions exist.
    index("document_versions_in_flight_idx")
      .on(t.status, t.lease_expires_at)
      .where(sql`${t.status} in ('queued', 'extracting')`),
  ],
);

export const extractionRuns = pgTable(
  "extraction_runs",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    version_id: bigint({ mode: "number" })
      .notNull()
      .references(() => documentVersions.id),
    attempt: integer().notNull(),
    prompt: text(),
    raw_response: text(),
    error: text(),
    created_at: createdAt(),
  },
  (t) => [index("extraction_runs_version_id_idx").on(t.version_id)],
);

export const extractedValues = pgTable(
  "extracted_values",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    version_id: bigint({ mode: "number" })
      .notNull()
      .references(() => documentVersions.id),
    field_key: text().notNull(),
    value: text(),
    evidence_quote: text(),
    gap_reason: text(),
    previous_value_id: bigint({ mode: "number" }).references((): AnyPgColumn => extractedValues.id),
    changed: boolean().notNull().default(false),
  },
  (t) => [
    unique("extracted_values_version_field_unique").on(t.version_id, t.field_key),
    check("extracted_values_gap_check", sql`(${t.value} is null) = (${t.gap_reason} is not null)`),
    check(
      "extracted_values_evidence_check",
      sql`${t.value} is null or ${t.evidence_quote} is not null`,
    ),
  ],
);

export const reviews = pgTable(
  "reviews",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    value_id: bigint({ mode: "number" })
      .notNull()
      .references(() => extractedValues.id),
    action: text().notNull(),
    corrected_value: text(),
    note: text(),
    origin: text().notNull(),
    source_review_id: bigint({ mode: "number" }).references((): AnyPgColumn => reviews.id),
    created_at: createdAt(),
  },
  (t) => [
    index("reviews_value_id_idx").on(t.value_id, t.created_at, t.id),
    check("reviews_action_check", sql`${t.action} in ('approve', 'correct')`),
    check("reviews_origin_check", sql`${t.origin} in ('reviewer', 'carried_over')`),
    check(
      "reviews_corrected_value_check",
      sql`(${t.action} = 'correct') = (${t.corrected_value} is not null)`,
    ),
    check(
      "reviews_source_review_check",
      sql`(${t.origin} = 'carried_over') = (${t.source_review_id} is not null)`,
    ),
  ],
);
