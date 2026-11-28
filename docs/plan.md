# Plan

Checklist of the brief's hard requirements, the build order, and which slice covers what.
Design lives in [decisions.md](decisions.md); the requirements come from [brief.md](brief.md).
Deadline: Saturday 28 November 2026, 23:59 UTC.

## Order

- [x] Shell: workspace, turbo tasks, compose, empty apps and packages
- [x] 1. Migrations and seed
- [x] 2. Upload, queue, worker with a fake LLM
- [x] 3. Failure and recovery
- [x] 4. Real extraction
- [x] 7a. UI: list and read-only detail
- [x] 5. Review and progress
- [x] 7b. UI: review actions
- [x] 6. New versions and carry-over
- [x] 7c. UI: carry-over and older versions
- [ ] 8. README and submission (README done; the fresh-clone check at HEAD and the session-log gist are left)

Each slice ends in something runnable, with its tests, and keeps `pnpm turbo run build test lint typecheck` green.

## Tests: two turbo tasks

- `test`: unit tests only. No Postgres, no Redis, no network. Must pass on a fresh clone without Docker.
- `test:integration`: needs `docker compose up -d postgres redis`. Runs against a separate `drp_test` database, which the task creates and migrates if missing. Files are named `*.int.test.ts` and are excluded from `test`.
- No automated test calls the real LLM API.

## 1. Checklist

Every item is a hard requirement from the brief, with how to test it.

### Monorepo and running

- **M1** Turborepo on pnpm, with `build`, `test` and `lint` doing real work. Test: on a fresh clone with Docker stopped, `pnpm install && pnpm turbo run build test lint` passes; a lint error or a failing test fails the run.
- **M2** One `docker compose up` on a fresh clone starts everything. Test: fresh clone, one command, all services up.
- **M3** That same command runs migrations and seeds version 1 only of the three fixtures. Test: three documents, each at version 1, no invoice v2; running it again changes nothing.

### API

- **A1** `POST /documents` (type + file) creates a document. Test: a curl upload returns 201 and an id.
- **A2** `POST /documents/:id/versions` adds a version. Test: a curl upload returns 201 and version 2.
- **A3** `GET /documents/:id` returns the current version, its status (one of `queued`, `extracting`, `extracted`, `failed`), and the extracted values once ready. The response says which version the values are from.
- **A4** `POST /values/:id/review` approves or corrects. The correction sits beside the extracted value in both API and UI. Test: after a correction, the response shows both values.
- **A5** `GET /documents/:id/progress` returns pending, approved, corrected and carried-over counts. Test: the counts add up to the field count.
- **A6** Postgres holds everything that must survive, and extraction goes through the Redis queue. Test: with the worker stopped, an upload leaves a `queued` row in Postgres and a job in Redis.

### Extraction

- **E1** An LLM extracts the document type's expected fields from the parsed PDF text. Test: with a key, the seeded invoice shows its 5 fields.
- **E2** Upload returns immediately and the status is visible meanwhile. Test: the POST returns in well under a second while extraction takes 10s or more; GET shows `queued`, then `extracting`.
- **E3** A restart or kill mid-extraction ends in `extracted` or a visible `failed`, never stuck. Test: `docker compose kill worker` mid-run, then start it again.
- **E4** Extracting the same version twice creates no duplicate values. Test: run the job twice, retry, and crash-recover; the value count stays at the field count.
- **E5** An LLM or parsing error leaves the version `failed` with a reason, and retryable. Test: make the extractor throw, see `failed` and `last_error`, retry.
- **E6** `FLUSHALL` plus a restart loses no value, review or status, and mid-flight documents finish or are retryable. Test: flush mid-extraction, restart the stack.
- **E7** Every value carries an evidence quote, and a quote that isn't in that version's parsed text becomes a gap (null value, reason). Test: a fake LLM returns an invented quote.
- **E8** A field the LLM can't find is a gap with a reason. Test: `median_household_income` on the market report, which isn't in the PDF.
- **E9** Version N's evidence and review view use N's text after N+1 exists. Test: after v2, v1 still returns v1's values, quotes and reviews, each quote checked against v1's stored text (the API also returns v1's stored text, which the UI highlights the quote in).
- **E10** The prompt and raw response are stored per extraction. Test: one `extraction_runs` row per LLM call.

### Re-extraction

- **R1** Unchanged evidence keeps its review, marked carried over.
- **R2** Changed evidence goes back to pending, with the previous value and review shown.
- **R3** Old versions and their reviews stay queryable. Test: row counts for v1 are identical before and after v2, and `?version=1` still returns them.
- **R4** A new version arriving while the previous one is extracting is accepted and waits behind it. Test: upload v2 during v1's extraction.
- **R5** Invoice v2, with all v1 values reviewed, leaves exactly `due_date` and `total_amount` pending. `invoice_number`, `issue_date` and `vendor_name` are carried over.

### UI

- **U1** A list with status, current version and review progress, which updates while extraction runs.
- **U2** A detail view with each value beside its source quote.
- **U3** Approve or correct per value. A correction takes a value and an optional note.
- **U4** Gaps are shown with their reasons.
- **U5** After re-extraction, carried-over and pending values look different, and changed values show the previous value and review.
- **U6** What needs attention is obvious in five seconds. Test: the pending count is at the top and pending rows come first.

### Tests, README, submission

- **T1** Tests for what is most likely to break (listed per slice).
- **D1** A README with the brief's seven sections, including the "unchanged" definition, the queue-behind policy, and why polling.
- **S1** The repo link opens for an outsider. Session logs are in a public gist, one file per session, not committed.

## 2. Slices

### Slice 1: migrations and seed

- **Build**
  - Drizzle schema for the five tables in decisions.md section 3, with a generated SQL migration.
  - A one-shot `migrate` compose service that runs migrations and then the seed. `api` and `worker` wait for it.
  - The seed reads `fixtures/documents.json` and inserts each document and its version 1 as `queued`, skipping rows that exist. It writes only to Postgres.
  - The `test:integration` turbo task and the `drp_test` setup.
- **Integration tests**
  - Migrate and seed twice gives 3 documents and 3 versions, with no error.
  - Invoice v2 is not seeded.
  - Duplicate `(document_id, version_number)` and `(version_id, field_key)` are rejected.
- **Run**: `docker compose up`, then `docker compose exec postgres psql -U drp -c "select document_id, version_number, status from document_versions"`. Run it again: the same 3 rows.
- **Covers**: M2, M3.

### Slice 2: upload, queue, worker with a fake LLM

- **Build**
  - `POST /documents`: the type must be a known type and the file must be a PDF. It inserts the document and v1 as `queued`, then enqueues `version-<id>`.
  - If the enqueue fails, the upload still returns 201. The enqueue must not be able to hold the response when Redis is down.
  - `GET /documents/:id`: every version's number, status and `last_error`, plus the values of the newest extracted version and which version they are from. `?version=N` returns another version's values.
  - Worker: the claim (token, attempts, lease, earlier-version rule) and the final write in one transaction fenced on the token.
  - Fake extractor, off by default, turned on only by `FAKE_LLM=1`, with `FAKE_LLM_DELAY_MS`. Until slice 4 there is no real extractor, so slices 2 and 3 are run with it on.
  - New dependency: `@fastify/multipart`.
- **Unit tests**
  - A non-PDF or an unknown type returns 400.
- **Integration tests**
  - An upload with no worker running returns 201 and `queued`.
  - An upload with Redis unreachable returns 201 within a second, and the row is `queued`.
  - A queued version is `extracting` during the fake delay and `extracted` after, with one value per expected field.
  - Running the same job twice leaves the value count unchanged.
  - The GET response names the version its values are from.
- **Run**: `FAKE_LLM=1 FAKE_LLM_DELAY_MS=5000 docker compose up -d --build`, then `curl -F type=invoice -F file=@fixtures/documents/invoice-001.pdf localhost:3000/documents`, then repeat `curl localhost:3000/documents/<id>` and watch the status change.
- **Note**: the three seeded documents stay `queued` in this slice. Nothing enqueues them until the sweeper exists.
- **Covers**: A1, A3, A6, E2, E4.

### Slice 3: failure and recovery

- **First step**: the kill test, to see what BullMQ does with a dead worker's job. This is unverified so far and decides how long recovery takes.
- **Build**
  - Heartbeat, reclaim on an expired lease, and the sweeper (on boot and every 10s) with the 3-attempt cap.
  - Errors set `failed` and `last_error`, fenced on the token.
  - `POST /versions/:id/retry`.
  - Finished jobs are removed from Redis. Stale results are logged to `extraction_runs`.
  - `FAKE_LLM_FAIL=1` makes the fake extractor throw.
- **Integration tests**
  - A lease expires and a second worker claims. The first worker's success write and failure write both change nothing, and values are written once.
  - The heartbeat extends the lease, and stops once the token no longer matches.
  - The sweeper enqueues a `queued` version with no Redis job (the flush case, and the failed-enqueue case from slice 2) and an `extracting` one with an expired lease.
  - A third crash sets `failed` with a reason.
  - When the extractor throws, the version is `failed` with `last_error`. Retry returns it to `queued` and it completes.
  - Retry on a version that isn't `failed`, or with a newer version present, returns 409.
  - A completed job id can be enqueued again.
- **Run** (with `FAKE_LLM_DELAY_MS=30000`)
  - Kill the worker mid-extraction, then `docker compose up -d`.
  - `docker compose exec redis redis-cli FLUSHALL` mid-extraction, then `docker compose restart`.
  - Both end `extracted`. The seeded documents are now picked up by the sweeper on boot.
- **Covers**: E3, E4, E5, E6, A6.

### Slice 4: real extraction

- **Build**
  - In `core`: whitespace normalization, the evidence check, and per-type value normalization.
  - In `worker`: unpdf text stored as `parsed_text`, and a prompt and tool schema built from the field definitions. The prompt tells the model to copy each value exactly as written.
  - The Anthropic call with a 60s timeout. One `extraction_runs` row per call, written even when the run fails.
  - The gap rules. Empty text or a missing key sets `failed` with a clear reason. A missing key never falls back to the fake extractor.
  - New dependencies: `@anthropic-ai/sdk`, `unpdf`.
- **Unit tests**
  - A quote matches across line breaks and runs of spaces (the invoice has `Total Due:      $5,230.29`, and the lease wraps sentences across lines).
  - Wrong case, an absent quote and an empty quote all fail the evidence check.
  - Money, date, percent and number normalization. Unparseable input keeps the trimmed string.
  - All four fixture PDFs parse to non-empty text.
- **Integration tests**
  - A fake LLM returning an invented quote produces a gap with a null value and a reason.
  - A fake LLM returning "not found" produces a gap with the model's reason.
  - An empty-text PDF, an LLM error and a timeout each end `failed` with a reason, and the run is logged.
  - No key and `FAKE_LLM` unset: `failed` with "ANTHROPIC_API_KEY is not set", and no values are written.
- **Run**: put a key in `.env` and `docker compose up`. The three seeded documents reach `extracted`. `curl localhost:3000/documents/doc-report-001` shows `median_household_income` as a gap. `select prompt, raw_response from extraction_runs` returns rows.
- **Covers**: E1, E5, E7, E8, E9, E10, M3.

### Slice 7a: UI list and read-only detail

- **Build**
  - A list with title, status and current version, polling every 2s while anything is `queued` or `extracting`.
  - A detail view with each value beside its quote, gaps with their reasons, and a `failed` version with its reason and a Retry button.
  - An upload form for a new document.
- **Run**: open `localhost:5173`, upload a PDF, and watch the status change without reloading.
- **Covers**: U1 (status and version), U2, U4, E2.

### Slice 5: review and progress

- **Build**
  - `POST /values/:id/review`. It locks the document row and only accepts values of the newest extracted version.
  - `GET /documents/:id/progress`.
  - Each value in `GET /documents/:id` includes its current review.
- **Integration tests**
  - Approve moves one value from pending to approved.
  - Correct without a value returns 400.
  - A correction leaves the extracted value untouched.
  - A second review wins, and both rows are kept.
  - A gap can be approved or corrected.
  - A value from an older version returns 409. An unknown id returns 404.
- **Run**: curl an approve and a correct, then `curl localhost:3000/documents/<id>/progress`.
- **Covers**: A4, A5.

### Slice 7b: UI review actions

- **Build**: approve and correct (value plus optional note) per row, progress in the list, the pending count at the top, and pending rows first.
- **Unit tests**: the function that turns a value and its review into a display state (pending, approved, corrected, carried over, changed, gap). No browser tests; listed as a cut in the README.
- **Run**: approve one value and correct another in the browser; the counts update.
- **Covers**: U1 (progress), U3, U6, A4.

### Slice 6: new versions and carry-over

- **Build**
  - `POST /documents/:id/versions`.
  - Carry-over inside the final transaction: find the source version, set `previous_value_id` and `changed`, and copy reviews as `carried_over`.
  - A pending value returns its previous value and that value's review. This includes a gap that was reviewed in the source version and is still a gap.
  - Carry-over compares `string` values case-insensitively. The stored value keeps its case. The evidence check stays case-sensitive.
- **Unit tests** (the "unchanged" rule in `core`)
  - Same value and the same quote, still in the new text: unchanged.
  - Changed value, or old quote missing from the new text: changed.
  - Text shifted by added lines: still unchanged (invoice v2 does this).
  - A different quote span in the new version, old quote still present, same value: changed (invoice v2 repeats the issue date in a new sentence). Changed from "unchanged" after review: equal quotes are what show the model cited the same evidence.
  - `MERIDIAN OFFICE SUPPLIES LLC` and `Meridian Office Supplies LLC` are equal for carry-over.
- **Integration tests** (fake LLM, so they're deterministic)
  - A reviewed unchanged value gets a `carried_over` review with `source_review_id` set. A corrected value carries its correction.
  - A changed value is pending with `changed = true` and returns the previous value and review.
  - Unchanged but never reviewed: pending, `changed = false`.
  - A gap corrected in v1 and still a gap in v2: pending, `changed = false`, and the v1 review is returned with it.
  - v1's rows and reviews are identical before and after v2. `?version=1` still returns v1's values, quotes and text.
  - v2 uploaded while v1 is extracting returns 201 and waits. Meanwhile GET returns v1's values, labelled as version 1.
  - If v1 failed, v2 proceeds with nothing to carry.
  - A review on a v1 value after v2 is extracted returns 409.
  - A v3 carry-over points at the v2 review row.
- **Run**: approve all 5 invoice values, then `curl -F file=@fixtures/documents/invoice-001.v2.pdf localhost:3000/documents/doc-invoice-001/versions`. Progress shows 3 carried over and 2 pending (`due_date`, `total_amount`). Repeat several times with the real model.
- **Covers**: A2, A3, R1, R2, R3, R4, R5, E9.

### Slice 7c: UI carry-over and older versions

- **Build**
  - A carried-over badge. Changed rows show the previous value and its review.
  - A gap that was reviewed in the previous version shows that review beside it.
  - An upload form for a new version.
  - A read-only link to each older version: its values, quotes and reviews, with no approve or correct actions.
- **Run**: after the slice 6 run, the invoice page shows 2 rows needing review at the top, each with its v1 value and review, and 3 carried-over rows. The v1 link shows v1 as it was.
- **Covers**: U5, E9, R3.

### Slice 8: README and submission

- **Build**: the seven README sections, then a fresh-clone `docker compose up`, then the session-log gist.
- **Covers**: D1, S1, R4 (documented), with a final check of M1, M2 and M3.

## 3. Coverage

| Items | Slices |
| --- | --- |
| M1, T1 | Every slice; final check in 8 |
| M2, M3 | 1, 4, 8 |
| A1, E2 | 2, 7a |
| A3 | 2, 6 |
| A6, E4 | 2, 3 |
| E3, E6 | 3 |
| E5 | 3, 4 |
| E1, E7, E8, E10 | 4 |
| E9 | 4, 6, 7c |
| A4 | 5, 7b |
| A5 | 5 |
| A2, R1, R2, R5 | 6 |
| R3 | 6, 7c |
| R4 | 6, 8 |
| U1 | 7a, 7b |
| U2, U4 | 7a |
| U3, U6 | 7b |
| U5 | 7c |
| D1, S1 | 8 |
