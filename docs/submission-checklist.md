# Final submission checklist

Status legend: **Verified** = I ran it and saw it pass (evidence below); **You** = needs an action or a decision only you can take; **Not verified** = could not be checked in the environment used.

## A. Verified in this working copy (10 Dec 2026)

Verification used a clean, throw-away Docker Compose project (separate containers, volume and ports; a fresh PostgreSQL volume), so it exercised a first start, not just a warm one.

| #   | Check                                                                     | Status       | Evidence                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `docker compose up` on an empty volume starts db, migrate, ingest and app | **Verified** | db healthy, 7 migrations applied, ingest `inserted=12 ... embedded=237`, app listening and `healthy`                                                                                                 |
| 2   | Second `docker compose up` is safe                                        | **Verified** | `database schema is up to date`; ingest `unchanged=12 ... embedded=0`; keys and data kept                                                                                                            |
| 3   | pgvector database works                                                   | **Verified** | semantic search returned the Leave Policy section; the vector extension is created by migration 0001                                                                                                 |
| 4   | Health and readiness                                                      | **Verified** | `/health` and `/ready` returned `{"status":"ok"}`                                                                                                                                                    |
| 5   | Key creation inside the stack, per-team `list_sources`                    | **Verified** | general 5, finance 8, hr 8 documents; the finance key got the generic not-found for `hr-salary-bands`                                                                                                |
| 6   | `POST /ask` auth and no-model behaviour                                   | **Verified** | no key: 401; valid key without `ANTHROPIC_API_KEY`: 503 `service_unavailable`                                                                                                                        |
| 7   | Audit rows written for those calls                                        | **Verified** | `audit_log` rows for unauthorized, ok, not_found, error                                                                                                                                              |
| 8   | Build                                                                     | **Verified** | `npm run build` exit 0                                                                                                                                                                               |
| 9   | Lint, format, type check                                                  | **Verified** | `npm run lint`, `format:check`, `typecheck` all exit 0                                                                                                                                               |
| 10  | Unit tests                                                                | **Verified** | `npm run test:unit`: 16 files, 360 tests passed                                                                                                                                                      |
| 11  | Integration tests (HTTP and PostgreSQL)                                   | **Verified** | `npm run test:integration`: 13 files, 314 tests passed                                                                                                                                               |
| 12  | Security tests                                                            | **Verified** | `npm run test:security`: 11 files, 292 tests passed                                                                                                                                                  |
| 13  | Evaluation tests                                                          | **Verified** | `npm run test:eval`: 5 files, 39 tests passed                                                                                                                                                        |
| 14  | Whole suite, nothing skipped                                              | **Verified** | `npm run test:all`: 34 files, 713 tests passed, 0 skipped, against a freshly created `ska_test` database                                                                                             |
| 15  | Evaluation run and report (with Claude)                                   | **Verified** | `npm run eval` with `ANTHROPIC_API_KEY` set wrote `reports/`; digest `f3c9805049047a9b...`. Hit@5 35/35, answer facts 77/77 runs, exact citation 31/35 questions, refusal 9/9, security 62/63 checks |
| 16  | Secrets excluded from Git                                                 | **Verified** | `git check-ignore` matches `.env`, `.env.*`, `*.docx`; a scan of every file Git would add found no key, password or private key (only synthetic fixtures in tests)                                   |

Test database for 10 to 14: created by `npm run db:create-test` in the clean compose database. All database tests ran; none were skipped.

## B. Open items for you

| #   | Item                                                                                                                                                                                                                                                                           | Status             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| 1   | **Run the evaluation with a Claude key** and commit the regenerated `reports/`.                                                                                                                                                                                                | **Done**           |
| 2   | Read the regenerated report. Q40 to Q44 (refusals), Q42 (strict "I don't know") and A3 and A4 pass. The failures are Q5, Q10, Q18 and Q27: each answer is correct but cites one extra related section, so the strict citation rule fails it. Expected answers were not edited. | **Done**           |
| 3   | Decide on attack A1: the key's literal "generic not found" is not met by MCP search (no restricted text leaks, but unrelated permitted passages are returned). Either accept and explain it, or add a relevance cutoff calibrated on held-out questions.                       | **You** (decision) |
| 4   | Create the **public** repository and push. This folder is a Git repository but has **no commits and no remote**; nothing has been committed or pushed. Before the first commit, run `git status` and `git add -n .` and check the file list.                                   | **You**            |
| 5   | Decide whether to publish `Assessment _ C2 Level.docx`. It is git-ignored by default (`*.docx` in `.gitignore`); remove that line to publish it.                                                                                                                               | **You** (decision) |
| 6   | Decide whether to keep `test_questions_all.md` in the public repo (the evaluation needs it; it is never indexed).                                                                                                                                                              | **You** (decision) |
| 7   | Rotate the Anthropic key that was once in `.env.example`, and revoke the demo HR key that appeared in a screenshot (`docker compose run --rm --no-deps -T app node dist/auth/cli.js revoke --key-id <id>`). Your local `.env` is git-ignored; do not show it on screen.        | **You**            |
| 8   | Test the MCP client configuration in the client you will demo (Claude Desktop, Cursor or Claude Code). The server side was verified; the client snippets in [mcp.md](mcp.md) follow each client's documentation but were not run here.                                         | **Not verified**   |
| 9   | `docker compose up` on a machine that is not this one (fresh clone: `cp .env.example .env`, set the password, `docker compose up`). Verified here only in an isolated project on this machine.                                                                                 | **Not verified**   |
| 10  | Record the 4 to 5 minute demo with [demo-script.md](demo-script.md). Item 1 is done, so the `/ask` results you show match the committed report.                                                                                                                                | **You**            |

## C. Before you push

- [ ] `git status` shows no `.env`, no `dist/`, no `node_modules/`, no `.cache/`.
- [ ] `grep -rn "ANTHROPIC_API_KEY=." .env.example` prints nothing (the example must not contain a real key).
- [ ] `docker compose config` (with your `.env`) is not pasted anywhere public: it expands secrets.
- [ ] README renders (the two Mermaid diagrams display on GitHub).
- [x] `reports/evaluation-report.md` is the regenerated one (its "Language model for /ask" row names `claude-sonnet-5-5`).

## D. Reproduce the verification

```bash
cp .env.example .env              # set POSTGRES_PASSWORD, DATABASE_URL, TEST_DATABASE_URL; optional ANTHROPIC_API_KEY
docker compose up -d              # or: docker compose up
npm ci && npm run db:create-test
npm run build && npm run lint && npm run format:check && npm run typecheck
npm run test:unit && npm run test:integration && npm run test:security && npm run test:eval
npm run test:all
npm run models:download           # once, if host tests cannot find the models
npm run eval                      # regenerates reports/ (end-to-end rows need ANTHROPIC_API_KEY)
```
