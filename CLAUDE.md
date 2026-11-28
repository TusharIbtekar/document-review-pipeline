# CLAUDE.md

Document Review Pipeline: PDFs are uploaded, an LLM extracts fields with evidence quotes, and a human approves or corrects each value in a web UI.
Revised versions are re-extracted, and reviews whose evidence is unchanged carry over. Brief: [docs/brief.md](docs/brief.md).

## Rules

- [docs/decisions.md](docs/decisions.md) is the source of truth for design. Link to it, don't copy it. If the code has to go against it, ask first.
- Postgres is the system of record. Redis only holds the BullMQ queue and must be safe to `FLUSHALL`.
- An evidence quote must appear in that version's `parsed_text`, otherwise the value is stored as a gap.
- No duplicate values per version. No document stuck in `queued` or `extracting`.
- Don't touch `fixtures/`.
- Write tests first for failure cases. Never change a test to make it pass: report the failure instead.
- No secrets in code, docs, or commits. Keys come only from `.env`.
- Ask before adding a dependency.
- Work one slice at a time and show the diff before moving on.
- Follow conventional commits
- The pre-commit hook blocks secrets and runs lint, typecheck and unit tests. Never bypass it with `--no-verify`.

## Commands

```sh
pnpm install
pnpm turbo run build
pnpm turbo run test
pnpm test:integration   # needs: docker compose up -d postgres redis
pnpm turbo run lint
pnpm turbo run typecheck
docker compose up
```
