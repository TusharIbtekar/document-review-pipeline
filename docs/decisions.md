# Decisions

Running log of design decisions.

## 1. Stack

| Concern    | Choice                                                    |
| ---------- | --------------------------------------------------------- |
| Monorepo   | pnpm workspaces + Turborepo                               |
| Language   | TypeScript everywhere                                     |
| API        | Fastify                                                   |
| Job queue  | BullMQ (Redis)                                            |
| Database   | Postgres via Drizzle; schema/migrations in Drizzle, queries as raw SQL (`sql` template) |
| UI         | React + Vite                                              |
| Tests      | Vitest                                                    |
| LLM        | Anthropic Claude Haiku 5.5 (`claude-haiku-5-5`) via `@anthropic-ai/sdk`, structured output through one forced, strict tool whose schema is built from `expected-fields.json`; thinking disabled (a one-page extraction doesn't need it) |
| PDF parser | unpdf                                                     |
| Upload     | `@fastify/multipart` for the PDF upload routes            |

## 2. Monorepo layout

```
apps/
  api/        Fastify HTTP API. Writes to Postgres, enqueues BullMQ jobs. Never calls the LLM.
  worker/     BullMQ worker. PDF parse, LLM call, evidence validation, recovery sweeper. Separate container.
  web/        React + Vite review UI.
packages/
  db/         Drizzle schema, migrations, seed (fixtures v1), raw SQL query functions, including the
              claim, the fenced completion and carry-over (one transaction, using core's rule).
  core/       Pure logic: field definitions per doc type, text normalization, evidence validation,
              per-type value normalization, carry-over comparison, the API response types
              (built by db, read by web), and the queue name and job ids shared by api and worker.
              No I/O, so it is the cheapest place to test what is most likely to break.
```

Turbo tasks: `build`, `test`, `lint`, `typecheck`, with `dependsOn: ["^build"]` so apps build after `db`/`core`. `test:integration` is a separate task (section 11).

API and worker are separate apps so killing the worker mid-extraction (the restart test) does not take the API down, and so the API dependency graph has no LLM SDK in it.

## 3. Schema

Postgres is the system of record. Redis only holds BullMQ coordination state and can be flushed at any time.

All primary keys are `bigserial` except `documents.id`. Sequential ids give a real order where one is needed. `created_at` is not one: `now()` is the transaction's start time, identical for every row in a transaction and possibly earlier than a row committed before it.

### documents

| Column | Notes |
| ------ | ----- |
| id     | text PK (fixture ids are strings like `doc-invoice-001`) |
| type   | `invoice` / `lease` / `market_report` |
| title  | |
| created_at | Display order only: the list sorts by it, ties broken by `id`. Each upload is its own transaction, so the caveat above doesn't bite; the three seeded fixtures share one and fall back to `id` order |

Current version = highest `version_number` in `document_versions`. Not stored on `documents`.

The document row is also the lock that serializes carry-over and reviews (section 7).

### document_versions

| Column           | Notes |
| ---------------- | ----- |
| id               | PK, referenced as `version_id` elsewhere |
| document_id      | FK `documents.id` |
| version_number   | |
| pdf_bytes        | bytea. One system of record; object storage (S3/MinIO + key column) at 10k documents |
| parsed_text      | Stored so evidence validation and the review UI for version N always use N's text, even after N+1 exists |
| status           | `queued` / `extracting` / `extracted` / `failed` |
| attempts         | Incremented on every claim. Reset to 0 by a manual retry |
| last_error       | User-visible failure reason |
| lease_expires_at | Set on claim, extended by heartbeat; an expired lease on an `extracting` row means the worker died |
| claim_token      | Random token set on claim. Every write the worker makes for this claim is fenced on it (section 5) |
| created_at       | |

`UNIQUE (document_id, version_number)`: old versions stay queryable, so versions are rows, never overwritten.

Status lives here, not in Redis, so it survives `FLUSHALL`.

A partial index, `document_versions_in_flight_idx (status, lease_expires_at) WHERE status IN ('queued', 'extracting')`, serves the sweep and the next-version lookup (migration `0001`). It holds only in-flight rows, so it stays small however many versions accumulate. The claim doesn't need it: it finds its row by primary key, and its earlier-version check uses the `(document_id, version_number)` unique index.

### extraction_runs (append-only)

| Column       | Notes |
| ------------ | ----- |
| id           | PK |
| version_id   | FK `document_versions.id` |
| attempt      | |
| prompt       | |
| raw_response | |
| error        | |
| created_at   | |

Debugging record of every LLM call, including runs whose result was discarded because their claim was stale. Never updated or deleted.

### extracted_values

| Column            | Notes |
| ----------------- | ----- |
| id                | PK, referenced as `value_id` |
| version_id        | FK `document_versions.id` |
| field_key         | e.g. `total_amount` |
| value             | Canonical form per field type (section 6); null when the field is a gap |
| evidence_quote    | Must appear in the version's `parsed_text` (whitespace-normalized), else stored as a gap. The value as the model returned it must also appear inside its quote (whitespace-collapsed, case-insensitive), else a gap: a real quote paired with an invented value is rejected. Checked against all 80 values in 16 stored real responses before adding it: none would have been rejected. A gap whose quote failed the check keeps that quote, for debugging; the UI never shows it as evidence |
| gap_reason        | Set when `value` is null (not found, or evidence failed validation) |
| previous_value_id | FK `extracted_values.id`: same field in the carry-over source version (section 6). Null when no earlier extracted version exists |
| changed           | false only when the field passes the "unchanged" test (section 6) or both versions are gaps; always false when there is no earlier extracted version |

`UNIQUE (version_id, field_key)`: extracting the same version twice cannot duplicate values, however the second run happens.

### reviews (append-only)

| Column           | Notes |
| ---------------- | ----- |
| id               | PK |
| value_id         | FK `extracted_values.id` |
| action           | `approve` / `correct` |
| corrected_value  | Set when `action = correct` |
| note             | Optional |
| origin           | `reviewer` / `carried_over` |
| source_review_id | FK `reviews.id`; for carried-over rows, the review it was copied from directly (a v3 carry-over points at the v2 carried-over row, not the original human review) |
| created_at       | |

Current review for a value = the row with the highest `id` for that `value_id`. Reviews are written under the document lock, so ids follow the order they were saved. `created_at` is each transaction's start time: two concurrent reviews can be saved in one order and timestamped in the other, so it is for display only.

Carry-over writes a new `reviews` row with `origin = carried_over` on the new version's value, pointing at the old review via `source_review_id`. The old version's reviews are untouched.

### Progress counts (derived, not stored)

Per current version: `pending` = no review, `approved` / `corrected` by latest review action with `origin = reviewer`, `carried over` = latest review has `origin = carried_over`. Gaps count like any other value.

## 4. Corrections live beside the extracted value

A correction is a `reviews` row with `corrected_value`; it never replaces `extracted_values.value`. The extracted value and its evidence quote are the provenance (what the LLM produced from which passage) and must not be mutated. API and UI show both: "extracted X, corrected to Y".

## 5. Extraction coordination

**Enqueue.** The API commits the version as `queued` in Postgres first, then enqueues. If the enqueue fails (Redis down), the upload still returns 201 and the sweeper enqueues the version later. The enqueue must not be able to hold the response.

**Claim (Postgres decides who works on what).** A worker claims a version in one `UPDATE ... RETURNING`: status `queued`, or `extracting` with an expired lease, **and no earlier version of the same document is `queued` or `extracting`**. On success it sets `status = extracting`, increments `attempts`, sets a new `claim_token` and `lease_expires_at = now() + 30s`. Zero rows returned means someone else owns it, it already finished, or an earlier version blocks it: the job completes as a no-op.

The version-ordering rule lives in this claim, not in Redis, so it holds after a flush or a duplicate job.

**Heartbeat.** While working, the worker extends `lease_expires_at` every 10s (a third of the lease, so one late heartbeat can't let a live claim lapse), fenced on `claim_token`. If the fenced update hits zero rows, the claim was lost and the worker stops.

**LLM timeout.** Each LLM request has a timeout (SDK `timeout` option), so a hung call cannot keep the heartbeat alive forever. Timeout is an LLM error: the version goes to `failed`. Value: 60s per request; SDK built-in retries apply on top.

**Fake mode.** Off by default. Turned on only by `FAKE_LLM=1` (with `FAKE_LLM_DELAY_MS` and `FAKE_LLM_FAIL=1`), for exercising the pipeline and the recovery paths without a key. It replaces only the model call: the real pipeline (PDF parsing, evidence and value checks, normalization, run log) runs around a stand-in that reads the same request Claude would and answers each field with the first line naming its label, the value being what follows the colon. On the invoice, vendor name and total come out as gaps under it. `FAKE_LLM_FAIL=1` makes that model call fail, so the failure goes through the real error path, prompt included. A malformed `FAKE_LLM_DELAY_MS` stops the worker at startup instead of silently meaning no delay. A missing API key never falls back to fake mode: that case is `failed` (section 8). The tests use a separate double, `fakeExtractor`, that skips the whole pipeline so dummy PDF bytes are enough.

**Final write, success.** One transaction: lock the document row (section 7), `UPDATE document_versions SET status = 'extracted' ... WHERE id = $1 AND claim_token = $token`; if zero rows, roll back and record the run as stale in `extraction_runs` (its `error` says the claim was lost). Otherwise insert the values and the carried-over reviews in the same transaction.

**Final write, failure.** Setting `status = failed` and `last_error` is fenced on `claim_token` the same way, so a stale worker cannot mark a version failed after another worker has taken it over.

**BullMQ job ids.** `jobId = "version-" + version_id`. The BullMQ docs reject digit-only custom ids ("Custom job ids must not be strings that consist only of digits", https://docs.bullmq.io/guide/jobs/job-ids) and forbid `:` in ids.

**Finished jobs are removed.** A job still in Redis blocks a new add with the same id ("if you add a job with an existing id then that job will just be ignored"; removed jobs "will not be considered as duplicates", same page). Jobs use `removeOnComplete: true` and `removeOnFail: true`, so a retry or sweeper re-enqueue is never silently dropped. Not count/age limits: those clean up lazily (https://docs.bullmq.io/guide/queues/auto-removal-of-jobs), so a finished job could keep blocking its id.

**Sweeper.** Runs on worker boot and every 10s. Re-enqueues every `queued` version, and every `extracting` one whose lease expired. A queued version blocked behind a busy earlier version of the same document is skipped: it is enqueued as soon as that version settles (see Next version), and the sweep picks it up only if that enqueue was lost. An expired-lease version is enqueued under its own job id, `version-N-reclaim-A` (A = the attempt that died): a killed worker's `version-N` job stays in BullMQ's active list until BullMQ's stall check frees it, and an add under that id would be ignored meanwhile. Repeated sweeps of the same dead attempt reuse the id, so BullMQ deduplicates them; when the old job is finally freed it runs and its claim no-ops. A version that reaches 3 attempts without finishing goes to `failed` ("extraction did not finish after 3 attempts (the worker crashed or was killed)").

**Next version.** When a version settles (`extracted` or `failed`), the worker enqueues the document's next `queued` version at once, so it doesn't wait up to 10s for the sweep. A failed enqueue there is ignored; the sweeper is the fallback.

**Restarts.** `api`, `worker` and `web` have `restart: unless-stopped`, which covers crashes. `api` (via `/health`) and `web` have healthchecks, and `web` starts only once `api` is healthy. `/health` is liveness only: it doesn't touch Postgres, so a database outage shows as 500s, not as an unhealthy API. The worker has no healthcheck: it has no HTTP port, nothing depends on it, and Compose wouldn't restart an unhealthy container anyway. Docker treats `docker kill` and `docker compose kill` as a manual stop, so a killed container stays down until it is started again (`docker compose up -d`); recovery then proceeds as above (measured: a killed worker's version showed as stalled at 30s and was claimed again at 33s by the next sweep; nothing lost).

**Shutdown.** On SIGTERM the worker stops taking jobs and gives running extractions 25s to finish. Then it aborts what is left and hands each version back with `releaseVersion`: `queued`, token and lease cleared, attempt refunded (a deliberate stop is not a crash), fenced on the claim token, with a run row saying it was released. It exits before compose's `stop_grace_period` of 30s ends in a SIGKILL, and the next worker's boot sweep picks the version up at once. Measured: `docker compose restart` (also after `FLUSHALL`) took about 25s and the version was claimed again 1s later.

## 6. Re-extraction and carry-over

**New version while the previous one is still extracting: queue.** The upload is accepted (201). The new version stays `queued` until every earlier version of the document is `extracted` or `failed` (enforced by the claim, section 5).

**Carry-over source.** The most recent earlier version with status `extracted`. None means everything is pending and `previous_value_id` is null.

**"Unchanged".** A field is unchanged when all three hold:
1. The new evidence quote equals the source version's quote, after whitespace normalization only, no case folding. Equal quotes mean the model cited the same evidence. A different quote for the same value goes to pending: the old review approved that value from that quote, and re-checking a value that did not change is the safe side. In the stored real-model runs, every field that carried (35 of 35) kept its quote exactly, so this costs little.
2. That quote still appears in the new version's `parsed_text`, checked with the same function as evidence validation (already true once the new quote has passed it).
3. The canonical values are equal. `string` fields are compared case-insensitively, because the model may return `MERIDIAN OFFICE SUPPLIES LLC` for one version and `Meridian Office Supplies LLC` for the next. The stored value keeps its case, and the evidence check in point 1 stays case-sensitive.

Anything else goes to pending.

**Value normalization.** Values are stored in canonical form by field type (`expected-fields.json`): money and percent as decimal strings, dates as ISO `yyyy-mm-dd`, numbers as decimals (a number written as words with digits in parentheses, like `twenty-four (24)`, takes the digits), strings trimmed. If normalization fails, the trimmed string is kept as the value (not a gap). Every expected field gets a row: a field missing from the model's answer is a gap ("the model did not return this field"). The prompt tells the model to copy each value exactly as written in the document. The raw LLM output stays in `extraction_runs.raw_response`.

**What carries.** Only reviews on non-gap values that pass the unchanged test.
- Gap in either version: pending. `changed = false` only if both are gaps. A reviewed gap that is still a gap in the next version is pending too, with the previous review shown beside it.
- Unchanged but never reviewed: pending, `changed = false`.
- Changed: pending, `changed = true`; UI shows the source version's value and review beside it.

## 7. Reviews

- Gaps can be approved (confirming the field is absent) or corrected (supplying a value).
- A corrected value is normalized per field type like an extracted one (e.g. `$5,300.00` is stored as `5300.00`), so it compares the same way. Unlike an extracted value, a correction that doesn't parse for its type (a date, money, percent or number field) is rejected with 400 and an example of the expected format, because a typo is best caught while the reviewer is still on the row. Text fields accept anything.
- Reviews are accepted only on values of the document's newest `extracted` version; any other value gets 409. A newer version that is still `queued` or `extracting` does not block reviews on the newest extracted one.
- `POST /values/:id/review` and the carry-over transaction both take `SELECT ... FOR UPDATE` on the `documents` row. A review submitted while carry-over runs either lands before it (and is carried) or after it (and is rejected because a newer version is now the newest extracted). No review is lost between versions. `review-order.int.test.ts` forces both orders by holding the lock while the two queue behind it.

## 8. Failures and retry

- No automatic retries in the worker. An LLM or parsing error sets `failed` with `last_error`. The SDK's built-in retries handle transient errors.
- Missing API key: `failed`, `last_error` = clear reason (e.g. "ANTHROPIC_API_KEY is not set").
- PDF with no extractable text (empty after whitespace normalization): `failed`, `last_error` = clear reason (e.g. "PDF contains no extractable text").
- `POST /versions/:id/retry`: only on a `failed` version that is the newest version of its document (any status for the newer one). Otherwise 409. Resets `attempts` to 0, sets `queued`, enqueues.
- Crashes are separate from errors: the sweeper recovers them, and after 3 attempts the version becomes `failed`.
- A failed save retries the save, not the extraction: up to 3 tries about 1s and 3s apart, with the same model answer and the same claim (the token fence makes a retry safe). If it still fails, the run is logged with its prompt and raw response and the version is set `failed` with "could not save the extraction: <the database's message>", retryable from the UI. The database's own message is used, never the driver's, which embeds the SQL and its parameters. If Postgres is unreachable even for that, the lease and the sweeper take over as for a crash.

## 9. UI

**Refresh.** Poll every ~2s while anything shown is `queued` or `extracting`, and every 15s otherwise, plus a refetch when the tab regains focus; a hidden tab doesn't poll. The idle poll exists because QA found that a page which stopped polling never noticed an upload made elsewhere (another tab, or the README's curl commands). Extraction takes seconds and there is one reviewer, so push (SSE) buys little.

**Scope.** Beyond the brief's list: upload forms for a new document and a new version, a Retry button on a `failed` version, a list filter for documents that need attention (failed, stalled, or with pending reviews; the list itself stays in upload order), and a read-only link to each older version (its values, quotes and reviews, with no review actions).

**Document text.** The parsed text of the version the values come from sits beside the table (below it on narrow screens), in the read-only view too. Clicking a quote highlights its passage there and scrolls only the panel, so the row stays put. The passage is found with `locateQuote` (`packages/core`), the evidence check's match (whitespace collapsed, case-sensitive) mapped back to offsets in the original text, so a quote across a line break or padded spaces highlights exactly those characters. A gap whose quote was rejected shows it labelled "Rejected quote": highlightable when it is in the text (the value was not in its quote), marked "Not found in the document" when it is not. Without stored text there is no panel; only the tests' `fakeExtractor` double stores none, while `FAKE_LLM=1` stores the parsed text. The previous version's quote beside a changed value is not in this text, so it is not highlightable.

## 10. Reading a document

`GET /documents/:id` returns every version's number, status and `last_error`, plus the values of the newest `extracted` version, and names the version those values are from. While a newer version is `queued`, `extracting` or `failed`, the values returned are still the previous extracted version's, so the reviewer keeps working. `?version=N` returns another version's values, which is how older versions and their reviews stay queryable. The values block also carries `text`: that version's stored `parsed_text`, for the UI's document-text panel (null when the version has none, as with the tests' `fakeExtractor` double).

Each version also carries `stalled`: true when it is `extracting` but its lease has expired, so its worker died and the sweeper has not handed it on yet. The UI shows such a version as "Stalled", with a banner saying it is retried once a worker is running, instead of claiming it is being extracted. It is derived from the lease in SQL; nothing extra is stored.

Each value also carries its current `review` (null means pending), `changed`, and `previous`: the same field in the carry-over source version, with its value, quote, gap reason and current review. That is what the UI shows beside a changed value or a reviewed gap.

Beyond the brief's endpoints: `GET /documents` lists each document with its newest version and its progress (for the UI list), and `GET /documents/:id/progress` returns the counts for the newest extracted version. `GET /versions/:id/runs` returns that version's extraction attempts, oldest first, each with its error, prompt and raw response; the document page shows them in a collapsed Extraction log that loads a version's runs only when it is opened.

## 11. Tests

- `test`: unit tests only, with no Postgres, Redis or network. `build`, `test` and `lint` pass on a fresh clone without Docker.
- `test:integration`: a separate turbo task that needs the compose Postgres and Redis. It runs against a separate `drp_test` database.
- No automated test calls the real LLM API.
