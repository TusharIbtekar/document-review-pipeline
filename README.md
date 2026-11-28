# Document Review Pipeline

PDFs go in, Claude extracts the fields for each document type, and a reviewer approves or corrects every value beside the exact passage it came from. When a revised PDF arrives, reviews whose evidence did not change carry over; changed values go back to the reviewer with the previous value and review beside them.

Design decisions, with the reasoning behind each: [docs/decisions.md](docs/decisions.md). Build plan and requirement checklist: [docs/plan.md](docs/plan.md).

## Run it

Needs Docker Compose 2.24 or later (for the optional `env_file`). The tests run on the host and need Node 26 and pnpm 9.12.3.

```sh
cp .env.example .env        # then set ANTHROPIC_API_KEY in .env
docker compose up
```

Open http://localhost:5173. The API is on http://localhost:3000.

`docker compose up` builds the image, runs migrations, seeds version 1 of the three fixture documents, and starts the API, the worker and the UI. The worker picks the seeded documents up as soon as it boots. The api and web services have healthchecks, and the UI starts only once the API reports healthy.

**What to click first**

1. Open the invoice. Every value sits beside its evidence quote; click a quote to highlight its passage in the document text beside the table. Gaps show why they are empty.
2. Approve the values, correct one (say the vendor name), and watch the progress counts.
3. On the same page, upload `fixtures/documents/invoice-001.v2.pdf` as a new version. When it finishes, three reviews are marked carried over and exactly two values (due date and total) are back to pending, each showing the version 1 value and review beside it.
4. Open the market report: `median_household_income` is a gap, because the report never states it.
5. At the bottom of any document, open the Extraction log: every attempt per version, with the exact prompt sent to the model and its raw response.

**Older versions** stay viewable after a new one exists. On the document page, the Versions list has a "View read-only" link for each older version (`#/documents/<id>?version=N`). It shows that version's values, quotes and reviews as they were, with no review actions. The API equivalent is `GET /documents/<id>?version=N`.

**Without an API key** the documents end up `failed` with "ANTHROPIC_API_KEY is not set". Add the key, run `docker compose up -d` so the worker sees it, and press Retry. `FAKE_LLM=1 FAKE_LLM_DELAY_MS=30000 docker compose up` runs the real pipeline (PDF parsing, evidence checks, normalization, run log) with a slow label-matching stand-in for the model that never calls the API: each field's value is taken from the first line naming its label, such as `Due Date: 2025-10-14`. On the invoice, vendor name and total come out as gaps under it, because no line says "vendor name" or "total amount".

**Tests**

```sh
pnpm install
pnpm turbo run build typecheck lint test        # unit tests; no Docker needed
docker compose up -d postgres redis
pnpm test:integration                           # runs against a separate drp_test database
```

No test calls the real LLM API. A husky pre-commit hook (installed by `pnpm install`) refuses a staged `.env` or Anthropic key, then runs lint, typecheck and the unit tests.

## Try the failure cases

The integration tests cover each of these (`pnpm test:integration`; the recovery tests are in `apps/worker/src/recovery.int.test.ts`). To watch them on the running stack, switch the worker to the fake extractor, so there is time to act and nothing calls the API:

```sh
FAKE_LLM=1 FAKE_LLM_DELAY_MS=30000 docker compose up -d --build
curl -s -F type=invoice -F file=@fixtures/documents/invoice-001.pdf localhost:3000/documents
# note documentId and versionId, then watch it go queued -> extracting -> extracted:
curl -s localhost:3000/documents/<documentId>
```

| Case | While the version is `extracting` | Expect |
| --- | --- | --- |
| Worker restarted | `docker compose restart worker` | The restart takes about 25 seconds while the worker hands the version back; it is claimed again a second later and `extracted` 30 seconds after that |
| Worker killed | `docker compose kill worker`, then `FAKE_LLM=1 FAKE_LLM_DELAY_MS=30000 docker compose up -d worker` | Stalled after the 30-second lease, claimed again by the next sweep (within 10 seconds), then the 30-second fake run |
| Redis flushed | `docker compose exec redis redis-cli FLUSHALL`, then `docker compose restart` | Like a worker restart: handed back, claimed again within a second of the restart, and every existing value and review is still there |
| New version mid-extraction | `curl -s -F file=@fixtures/documents/invoice-001.v2.pdf localhost:3000/documents/<documentId>/versions` | 201 and `queued`; it starts as soon as the earlier version settles |
| Extraction error | `FAKE_LLM=1 FAKE_LLM_FAIL=1 docker compose up -d worker`, then upload | `failed` with "LLM extraction failed: fake model failure"; after `FAKE_LLM=1 docker compose up -d worker`, `curl -X POST localhost:3000/versions/<versionId>/retry` (or the Retry button) brings it to `extracted` |

`docker compose up -d` without `FAKE_LLM` puts the real extractor back.

## Layout

```
apps/api       Fastify HTTP API. Writes to Postgres and enqueues jobs. Never calls the LLM.
apps/worker    BullMQ worker: PDF parsing, the Claude call, evidence checks, recovery sweeper.
apps/web       React + Vite review UI, served by vite preview with an /api proxy.
packages/db    Drizzle schema and migrations, seed, and every SQL query (raw SQL via the sql template).
packages/core  Pure logic with no I/O: field definitions, whitespace and value normalization,
               the evidence check, the "unchanged" rule, and the API response types the UI reads.
```

Why these boundaries:

- **API and worker are separate processes**, so killing the worker mid-extraction never takes uploads down, and the API's dependency tree has no LLM SDK in it. All services are built from one Docker image for simplicity, so that separation lives in the package graph, not the image.
- **All SQL lives in `packages/db`.** Both apps go through the same claim, completion and review functions, so the rules that keep data consistent (locks, fences, constraints) live in one place.
- **`packages/core` holds the logic most likely to be wrong in a subtle way.** It has no I/O, so it gets the densest unit tests.

Turbo runs `build`, `typecheck`, `lint` (type-aware ESLint) and `test` in dependency order. `test:integration` is a separate, uncached task that runs one package at a time, because the packages share one test database.

## Schema

```
documents ──< document_versions ──< extracted_values ──< reviews
                     │                      │                │
                     └──< extraction_runs   └─ previous_value_id   └─ source_review_id
```

| Table | What it holds | Why |
| --- | --- | --- |
| `documents` | id, type, title | The stable identity across versions. Its row is also the lock that serializes carry-over and reviews. |
| `document_versions` | PDF bytes, parsed text, status, attempts, lease, claim token | One row per upload, never overwritten, so old versions stay queryable. Status lives here, not in Redis. The parsed text is stored, so version N's evidence is always checked against version N's text. A partial index on in-flight rows (`queued`, `extracting`) serves the sweep. |
| `extracted_values` | one row per expected field: value or gap reason, evidence quote, `previous_value_id`, `changed` | `unique (version_id, field_key)` makes duplicate values impossible. A CHECK requires each row to be either a value with evidence or a gap with a reason. |
| `reviews` | approve or correct, corrected value, note, origin (`reviewer` or `carried_over`), `source_review_id` | Append-only. The current review is the one with the highest `id`: ids are assigned under the document lock, so they follow the order reviews were saved, while `created_at` (a transaction's start time) can disagree when two reviews race. A carried-over review is a new row on the new value that points at the review it was copied from. |
| `extraction_runs` | prompt, raw response, error per attempt | Append-only debugging log, including runs whose result was thrown away because another worker took over. Readable in each document's Extraction log, or at `GET /versions/:id/runs`. |

A correction never replaces the extracted value; it sits beside it in `reviews`. The extracted value and its quote are the provenance (what the model read and where), so they are never mutated. Progress counts are derived in SQL from the current review of each value, never stored.

## How extraction is coordinated

**Postgres decides; Redis only carries wake-up calls.** A job is just "look at version N" (id `version-N`), and a worker acts only when Postgres agrees.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart TB
    browser["Browser"] --> web["web<br/>React UI"]
    web -- "/api proxy" --> api["api<br/>Fastify HTTP"]
    api -- "enqueue version-N" --> redis[("Redis<br/>BullMQ jobs only")]
    api -- "write versions and reviews" --> pg[("Postgres<br/>system of record")]
    redis -- "job version-N" --> worker

    subgraph worker["worker: one extraction"]
        direction LR
        claim["Claim<br/>token + 30s lease"] --> parse["Parse<br/>PDF text"]
        parse --> ask["Ask Claude<br/>strict tool"]
        ask --> check["Check evidence<br/>quote in text,<br/>value in quote"]
        check --> save["Fenced save<br/>values + carried-over<br/>reviews"]
    end

    subgraph background["worker: background"]
        direction LR
        hb["Heartbeat<br/>extends the lease<br/>every 10s"]
        sw["Sweeper<br/>re-enqueues stranded<br/>versions every 10s"]
    end

    worker -- "extract fields" --> claude["Claude Haiku 5.5"]
    worker -- "claim and save" --> pg
    background -- "lease, stranded versions" --> pg
```

```mermaid
sequenceDiagram
    participant U as Reviewer
    participant A as api
    participant P as Postgres
    participant R as Redis
    participant W as worker
    participant C as Claude
    U->>A: POST /documents (PDF)
    A->>P: insert version, status queued
    A-->>U: 201 (never waits on Redis)
    A-)R: enqueue version-N
    R-)W: job version-N
    W->>P: claim: UPDATE ... RETURNING<br/>new token, 30s lease, attempt + 1
    W->>W: parse PDF text
    W->>C: forced strict tool call
    Note over W,P: heartbeat extends the lease every 10s, fenced on the token
    C-->>W: value, quote, not-found reason per field
    W->>W: quote in this version's text? value in its quote? else a gap
    W->>P: one transaction: lock document,<br/>set extracted if the token still matches,<br/>insert values and carried-over reviews
    W->>P: log run (prompt, raw response)
    W-)R: enqueue the document's next queued version
```

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
    upload(["upload or<br/>new version"]) --> queued
    queued -- "claim, once no earlier<br/>version is busy" --> extracting
    extracting -- "fenced save" --> extracted
    extracting -- "error, or save<br/>keeps failing" --> failed
    extracting -- "worker died,<br/>lease expired" --> stalled["stalled<br/>still extracting in Postgres,<br/>shown as Stalled"]
    stalled -- "sweeper,<br/>new claim" --> extracting
    stalled -- "3 claims without<br/>finishing" --> failed
    failed -- "Retry" --> queued
```

| What fails | What happens |
| --- | --- |
| Redis down at upload | 201 anyway; the sweeper enqueues it once Redis is back |
| Worker stopped or restarted | Running extractions get 25s to finish; anything left is handed back as `queued` (fenced, attempt refunded, run logged) and claimed as soon as a worker is up. Tested: re-claimed 1s after the restart |
| `FLUSHALL`, then restart | Nothing lost; the sweeper re-enqueues from Postgres. Tested: the restart handed the version back, it was re-claimed 1s later, and nothing earlier changed |
| Worker killed | No chance to hand back: stalled once the 30s lease expires, then the next sweep re-enqueues it under a reclaim job id, so the dead worker's job can't block it. Tested: stalled at 30s, re-claimed at 33s. Docker counts `docker kill` as a manual stop, so start the container again |
| Postgres down at upload | 500 with a generic error, nothing written, fine once it's back. Tested |
| Postgres down mid-extraction | Stalled once the lease expires, re-extracted when Postgres returns. Tested: done 42s after it came back |
| Save fails | Tried 3 times, about 1s and 3s apart, with the same model answer, then `failed` with the database's reason and a Retry button |
| LLM error, timeout or refusal | `failed` with the reason, run logged, Retry |
| Two workers on one version | Only the current claim token can write; the other result is logged as stale |
| Same version extracted twice | Claim, fenced write and a unique constraint each stop it |

## Decisions the brief left open

Each is argued in [docs/decisions.md](docs/decisions.md); the short version:

- **What "unchanged" means.** A field carries its review only if the model cited the same evidence (the new quote equals the old one, whitespace-normalized, case-sensitive, and it is in the new text wherever it now sits) and the values are equal (case-insensitive for text, canonical form for dates, money and numbers). The same value from a different passage goes back to pending, because the review approved it from the old quote; in the real runs every carried field kept its quote. Anything else goes back to pending. A gap never carries, but a reviewed gap shows its previous review.
- **New version while the previous one is extracting: queue.** The upload is accepted and waits behind the earlier version, so carry-over always compares against a finished version. Rejecting loses the upload; superseding means cancelling an LLM call mid-flight for no gain at this size.
- **What "verbatim" means.** A quote counts as evidence only if it appears in that version's parsed text once runs of whitespace are collapsed, because the PDF parser wraps lines (a real lease quote spans a line break). The match is case-sensitive, and anything else becomes a gap. The value itself must also appear inside its quote (ignoring case and spacing), so a real passage paired with an invented value is a gap too.
- **Corrections live beside the value**, not in place of it (see Schema). A correction must parse for its field's type (`2025-02-30` for a date is refused with an example of the expected format); an extracted value that doesn't parse is kept as text for the reviewer to judge.
- **Only the newest extracted version takes reviews.** A review racing a carry-over either lands first and is carried, or lands after and gets a 409; both take the document lock.
- **Polling, not streaming.** The UI polls every 2 seconds while something is queued or extracting, and every 15 seconds otherwise (and when you come back to the tab), so a page left open still notices an upload made elsewhere. A hidden tab doesn't poll. Extraction takes seconds and there is one reviewer, so a push channel would add moving parts without changing what anyone sees.
- **The model.** Claude Haiku 5.5 with one forced, strict tool whose schema is built from `expected-fields.json`, so every field comes back as value, evidence and not-found reason. Thinking is off; a one-page extraction does not need it. The model is told to copy values exactly; normalization happens afterwards in code.
- **No automatic retries in the worker.** The SDK retries transient API errors. Anything else becomes a visible `failed` with a Retry button, rather than a silent loop.
- **PDFs are stored in Postgres** (`bytea`): one system of record, at this size.

## The model on the fixtures

All three seeded fixtures and the revised invoice were run through Claude Haiku 5.5 (`claude-haiku-5-5`), with thinking off and one forced, strict tool:

- **Invoice, lease and market report:** every field came back with a verbatim quote, including quotes that span line breaks. The report's `median_household_income` came back as a gap with the reason "The document does not state median household income." The report took about 6 seconds.
- **Invoice v1 to v2, three runs:** each time, exactly `due_date` and `total_amount` went back to pending and the other three reviews carried over, the vendor-name correction included.
- **The lease's `term_months`** is written "twenty-four (24)" in the document; the normalizer takes the digits, so it is stored as `24`.
- **The first real request failed:** the API allows at most 16 nullable properties in a strict tool schema, and the report's 6 fields needed 18. Each field is now three plain strings, with `""` for "not found", and a unit test keeps unions out of the schema.

## How this was built with Claude Code

I built this with Claude Code (Claude Opus 5.5 for most of the build, Claude Fable 5.2 for the planning step).

- **Designed first.** Made the system design on paper first, then gave Claude the stack and the schema and had it write them up in `decisions.md`. My corrections to that draft: an id and `created_at` on `reviews` and `extraction_runs` so "latest review" has something to sort on, a timeout on LLM calls so a hung call can't keep a heartbeat alive forever, and the version order enforced in the Postgres claim instead of Redis.
- **I made the decisions; Claude asked.** Before any code, Claude interviewed me in rounds about the schema, the queue, carry-over and failure handling. Those answers became [docs/decisions.md](docs/decisions.md), and [docs/plan.md](docs/plan.md) turned the brief into a testable checklist and an order of slices.
- **One slice at a time, a commit per step.** Each slice came with its tests (failure cases first), and every step is its own commit, so each can be reviewed on its own. [CLAUDE.md](CLAUDE.md) holds the rules it worked under: `decisions.md` is the source of truth, a test is never changed just to make it pass, a new dependency needs my OK, no secrets.
- **Reviewed every diff, and the reviews changed the code.** Questions I raised while reading changes, each of which became a fix with tests: what happens when saving a result fails (now retried, then `failed` with a Retry button); what a correction that doesn't parse does (now a 400 with the expected format); whether shutdown needs a grace period (in-flight claims are now handed back, fenced on the claim token); whether picking the current review by `created_at` can misorder two concurrent reviews (it could; reviews are now ordered by id); and whether fake mode skipped too much (it now runs the real pipeline with a stand-in model). Running against the real API caught what the mocked tests couldn't: the strict tool schema had too many union-typed fields, and `term_months` came back as "twenty-four (24)".
- **Parallel work in isolated worktrees.** Pieces that didn't depend on each other (the pure `core` logic, the review API, the three UI slices) went to subagents in separate git worktrees. The main session reviewed and merged each one.
- **Checks on the real stack,** not just the tests: killing the worker and flushing Redis mid-extraction, plain `docker compose up` on a fresh clone, and the real model on every fixture.
- **Guardrails that stay:** the pre-commit hook, and three agents in `.claude/agents/`: `code-reviewer` (checks a diff against the decisions), `qa` (runs the checklist), and `submission-evaluator` (grades the project against the brief).

## What I cut, and what I would do next

- **No browser tests.** The UI's display logic is unit-tested; the components are not. Next: a few Playwright flows (review, upload v2, retry).
- **No auth, no pagination, no deploy.**
- **`FAKE_LLM` mode stands in for the model with label matching.** It runs the real pipeline, but the stand-in only finds fields whose label appears in the text, so on the invoice vendor name and total come out as gaps. It is for exercising the pipeline and the recovery paths without a key, not for judging extraction quality.
- **A killed worker's extraction is retried, not resumed:** it starts over (a second model call) once its 30-second lease expires and the next sweep picks it up, about 30 to 40 seconds after the kill. A clean stop or restart hands it back at once.
- **Values are shown in canonical form** (`5230.29`, `2025-10-14`), without currency or locale formatting.

## At 10,000 documents

- **PDFs move to object storage** (S3 or similar), with a key column; Postgres keeps metadata and parsed text.
- **The list endpoint gets pagination.** Progress is currently computed for every document on each request; at that size it becomes a paginated query or a per-version summary kept up to date in the review transaction.
- **`extraction_runs` gets a retention policy.**
- **The reviews index becomes `(value_id, id)`.** It is `(value_id, created_at, id)` today, from before the current review was picked by id alone.
- **More workers.** The claim and fence already make concurrent workers safe; the limit becomes the Anthropic rate limit, so add a BullMQ rate limiter and back off on 429s. Bulk re-extractions go through the Message Batches API at half the cost. The system prompt and tool schema are a stable prefix worth caching.
- **The UI** moves from polling to SSE or conditional requests once many reviewers watch many documents at once.
