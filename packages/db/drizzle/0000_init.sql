CREATE TABLE "document_versions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"version_number" integer NOT NULL,
	"pdf_bytes" "bytea" NOT NULL,
	"parsed_text" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"lease_expires_at" timestamp with time zone,
	"claim_token" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_versions_document_version_unique" UNIQUE("document_id","version_number"),
	CONSTRAINT "document_versions_status_check" CHECK ("document_versions"."status" in ('queued', 'extracting', 'extracted', 'failed')),
	CONSTRAINT "document_versions_version_number_check" CHECK ("document_versions"."version_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_type_check" CHECK ("documents"."type" in ('invoice', 'lease', 'market_report'))
);
--> statement-breakpoint
CREATE TABLE "extracted_values" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"version_id" bigint NOT NULL,
	"field_key" text NOT NULL,
	"value" text,
	"evidence_quote" text,
	"gap_reason" text,
	"previous_value_id" bigint,
	"changed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "extracted_values_version_field_unique" UNIQUE("version_id","field_key"),
	CONSTRAINT "extracted_values_gap_check" CHECK (("extracted_values"."value" is null) = ("extracted_values"."gap_reason" is not null)),
	CONSTRAINT "extracted_values_evidence_check" CHECK ("extracted_values"."value" is null or "extracted_values"."evidence_quote" is not null)
);
--> statement-breakpoint
CREATE TABLE "extraction_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"version_id" bigint NOT NULL,
	"attempt" integer NOT NULL,
	"prompt" text,
	"raw_response" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"value_id" bigint NOT NULL,
	"action" text NOT NULL,
	"corrected_value" text,
	"note" text,
	"origin" text NOT NULL,
	"source_review_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reviews_action_check" CHECK ("reviews"."action" in ('approve', 'correct')),
	CONSTRAINT "reviews_origin_check" CHECK ("reviews"."origin" in ('reviewer', 'carried_over')),
	CONSTRAINT "reviews_corrected_value_check" CHECK (("reviews"."action" = 'correct') = ("reviews"."corrected_value" is not null)),
	CONSTRAINT "reviews_source_review_check" CHECK (("reviews"."origin" = 'carried_over') = ("reviews"."source_review_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_version_id_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."document_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_previous_value_id_extracted_values_id_fk" FOREIGN KEY ("previous_value_id") REFERENCES "public"."extracted_values"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extraction_runs" ADD CONSTRAINT "extraction_runs_version_id_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."document_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_value_id_extracted_values_id_fk" FOREIGN KEY ("value_id") REFERENCES "public"."extracted_values"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_source_review_id_reviews_id_fk" FOREIGN KEY ("source_review_id") REFERENCES "public"."reviews"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "extraction_runs_version_id_idx" ON "extraction_runs" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "reviews_value_id_idx" ON "reviews" USING btree ("value_id","created_at","id");