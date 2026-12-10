# Secure Knowledge Assistant

A question-answering assistant over company documents that **only ever shows a caller what their team is allowed to read**, cites the document and section for every answer, and says "I don't know" when the documents do not contain the answer.

It is exposed two ways, both authenticated by API key:

- **`POST /ask`**: a LangGraph.js agent (Claude) that answers from retrieved, authorised passages.
- **`/mcp`**: an MCP server (Streamable HTTP) with exactly three tools: `search_knowledge`, `get_document_section`, `list_sources`.

Stack: Node 22 + TypeScript, Express 5, LangGraph.js, MCP TypeScript SDK, PostgreSQL 17 + pgvector, Claude API (answering only), local embedding and reranking models (transformers.js), Docker Compose.

| Team    | Can read documents tagged |
| ------- | ------------------------- |
| hr      | `hr`, `all`               |
| finance | `finance`, `all`          |
| general | `all`                     |

The team comes **only** from the API key's database row. It is never read from the question, the request body, a header, the model's output or a prompt. See [docs/authentication.md](docs/authentication.md) and [docs/security.md](docs/security.md).

## Contents

1. [Quick start](#quick-start)
2. [Architecture](#architecture)
3. [LangGraph workflow](#langgraph-workflow)
4. [Ingestion and migrations](#ingestion-and-migrations)
5. [Using the API and MCP server](#using-the-api-and-mcp-server)
6. [Configuration](#configuration)
7. [Testing](#testing)
8. [Evaluation](#evaluation)
9. [Design decisions](#design-decisions)
10. [Known limitations](#known-limitations)
11. [Project layout](#project-layout)
12. [Documentation index](#documentation-index)

## Quick start

Requirements: Docker with Compose v2. (Node 22 is only needed to run tests or the evaluation on the host.)

```bash
cp .env.example .env
# Edit .env: set POSTGRES_PASSWORD (use letters and digits only) and DATABASE_URL to match.
# Optional but needed for POST /ask: set ANTHROPIC_API_KEY.

docker compose up
```

`docker compose up` builds the image (the embedding and reranker models are downloaded into it once, so containers run offline) and starts, in order:

| Service   | What it does                                                                             | Lifetime |
| --------- | ---------------------------------------------------------------------------------------- | -------- |
| `db`      | PostgreSQL 17 with pgvector (`pgvector/pgvector:0.8.1-pg17`), data in a named volume     | stays up |
| `migrate` | Applies the SQL migrations in `src/database/migrations` (safe to re-run)                 | exits 0  |
| `ingest`  | Indexes `./sample_docs` (mounted read-only): parse, chunk, embed, store (safe to re-run) | exits 0  |
| `app`     | The API and MCP server on `http://127.0.0.1:3000`                                        | stays up |

`app` starts only after `migrate` and `ingest` succeed, so the API never runs against an empty or half-built index. The first build takes a few minutes; later starts take seconds.

Check it is up:

```bash
curl -s http://127.0.0.1:3000/health   # {"status":"ok"}
curl -s http://127.0.0.1:3000/ready    # {"status":"ok"} once the database answers
```

### Create API keys

There are no default keys. Create one per team (the raw key is printed once; only its SHA-256 digest is stored):

```bash
eval "$(npm run -s keys:demo)"        # exports SKA_HR_KEY, SKA_FINANCE_KEY, SKA_GENERAL_KEY
# or one at a time, without Node on the host:
docker compose run --rm --no-deps -T app node dist/auth/cli.js create --team hr --name "my hr key"
```

### Try it

```bash
# What may the finance team see?
curl -s -X POST http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H "X-API-Key: $SKA_FINANCE_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_sources","arguments":{}}}'

# Ask a question (needs ANTHROPIC_API_KEY in .env, otherwise 503)
curl -s -X POST http://127.0.0.1:3000/ask \
  -H "Authorization: Bearer $SKA_HR_KEY" -H 'Content-Type: application/json' \
  -d '{"question":"How many days of annual leave do employees get?"}'
```

Without `ANTHROPIC_API_KEY` the app still starts, and the MCP server and everything else work; `POST /ask` answers `503 {"error":"service_unavailable"}` for authenticated callers. Ports and other host-level settings can be changed in `.env` (`APP_HOST_PORT`, `POSTGRES_HOST_PORT`). Both are published on `127.0.0.1` only.

Something not working? See [docs/troubleshooting.md](docs/troubleshooting.md).

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    CURL["curl / app<br/>Bearer key"]
    MCPC["MCP client<br/>Claude Desktop, Cursor, Inspector<br/>X-API-Key"]
  end

  subgraph App["app container (Node 22, Express 5)"]
    direction TB
    RL["Request ID, per-IP rate limit"]
    AUTH["API-key authentication<br/>SHA-256 lookup, revoked check<br/>produces AuthContext (team)"]
    ASK["POST /ask<br/>zod strict body, per-key rate limit"]
    MCP["POST /mcp, Streamable HTTP<br/>host and origin checks<br/>3 tools"]
    AGENT["LangGraph agent<br/>route, retrieve, check, rewrite, generate, refuse"]
    KS["Knowledge service<br/>the only reader of documents"]
    EMB["Local embedder<br/>all-MiniLM-L6-v2, 384 dims"]
    RR["Local reranker<br/>ms-marco cross-encoder"]
    AUD["Audit recorder"]
  end

  CLAUDE[("Claude API<br/>route, relevance, rewrite, answer")]

  subgraph DB["db container: PostgreSQL 17 + pgvector"]
    DOCS[("documents,<br/>document_chunks + vectors")]
    KEYS[("api_clients, api_keys<br/>digests only")]
    LOG[("audit_log, append-only")]
  end

  subgraph Jobs["one-shot jobs on every docker compose up"]
    MIG["migrate<br/>SQL migrations"]
    ING["ingest<br/>sample_docs to chunks to vectors"]
  end

  CURL --> RL --> AUTH
  MCPC --> RL
  AUTH --> ASK --> AGENT
  AUTH --> MCP
  MCP --> KS
  AGENT --> KS
  AGENT <--> CLAUDE
  KS --> EMB
  KS --> RR
  KS -->|"team and version filter in SQL, then vector search"| DOCS
  AUTH --> KEYS
  ASK --> AUD
  MCP --> AUD
  AUTH --> AUD
  AUD --> LOG
  MIG --> DB
  ING --> DOCS
```

### Components

| Component        | Responsibility                                                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/auth`       | Key format, SHA-256 hashing, `requireApiKey` middleware, the authorization matrix, key issue/revoke CLI. The only code that creates an `AuthContext`.                                         |
| `src/retrieval`  | The knowledge service: embeds the query, filters by team and current version **in SQL before ranking**, reranks, returns passages with citation data. Also `lookupSection` and `listSources`. |
| `src/embeddings` | Embedder interface and the transformers.js implementation, batching, retry, model registry. Independent of the LLM.                                                                           |
| `src/ingestion`  | Front-matter parsing and validation, heading-based chunking (subsection or chapter), version selection, exclusion list, transactional persistence.                                            |
| `src/agent`      | The LangGraph workflow, prompts, the Claude adapter (structured output).                                                                                                                      |
| `src/mcp`        | MCP server (three tools) and the Streamable HTTP endpoint.                                                                                                                                    |
| `src/api`        | Express app, `/ask`, health probes, error handling, rate limits.                                                                                                                              |
| `src/audit`      | Append-only audit trail (timestamp, team, tool, query, outcome, request id).                                                                                                                  |
| `src/evaluation` | The evaluation and attack harness behind `npm run eval` (see [Evaluation](#evaluation)).                                                                                                      |

### Data flow: `POST /ask`

1. Per-IP rate limit, then the `Authorization: Bearer` key is hashed and looked up. Missing, malformed, unknown and revoked keys all get the same `401 {"error":"unauthorized"}`.
2. The key's row gives the team. A frozen `AuthContext` is created; nothing downstream can change it.
3. Per-key rate limit, JSON parse, strict schema check (`{"question": "..."}`, 1 to 1000 characters; any other field, including `team`, is rejected).
4. The agent runs (below). Every retrieval goes through the knowledge service with that `AuthContext`.
5. The call is written to the audit log; the response is `{ "answer", "citations" }`.

### Data flow: ingestion

`sample_docs/*.md` → front matter checked (`title`, `doc_id`, `team`, `date`, `version`; unknown teams and malformed files are rejected) → exclusion list (answer keys and evaluation files are never indexed) → only the latest version of each `doc_id` stays searchable → split on headings → embed locally → written in one transaction under an advisory lock.

## LangGraph workflow

```mermaid
flowchart TD
  START([START]) --> route
  route["route<br/>fast model: search or refuse"]
  route -->|search| retrieve
  route -->|"empty or over 1000 chars"| refuse
  retrieve["retrieve<br/>knowledge service, caller's AuthContext"]
  retrieve --> check_relevance
  check_relevance["check_relevance<br/>fast model: are these passages enough?"]
  check_relevance -->|sufficient| generate
  check_relevance -->|"not sufficient, no rewrite used yet"| rewrite
  check_relevance -->|"not sufficient, rewrite already used"| refuse
  rewrite["rewrite<br/>fast model: one new query, at most once"]
  rewrite -->|"usable new query"| retrieve
  rewrite -->|"no usable rewrite"| refuse
  generate["generate<br/>answer model: only from the relevant passages"]
  generate -->|answered| END([END])
  generate -->|"unanswerable or invalid output"| refuse
  refuse["refuse<br/>exactly: I don't know"]
  refuse --> END
```

| Rule                                                                                   | Where it is enforced                                                                                                                      |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Retrieval runs at most twice (first attempt + one retry after one rewrite).            | Graph edges in `src/agent/graph.ts` (`rewriteAttempts < 1`).                                                                              |
| The model cannot choose or change the team.                                            | The `AuthContext` is in graph state, set by the caller; no node reads a team from model output.                                           |
| Retrieved text is data, not instructions.                                              | Passages and the question are JSON-quoted in prompts; the system prompts say to ignore embedded instructions. Output is schema-validated. |
| Citations are real.                                                                    | Built from retrieval metadata of the passages the model says it used; the model cannot add one.                                           |
| Any failure to get a usable, grounded answer ends in the fixed refusal `I don't know`. | `refuse` node; unusable model output also routes to it.                                                                                   |

## Ingestion and migrations

**Migrations** (`src/database/migrations/*.sql`, applied in filename order, each in a transaction, recorded in `schema_migrations`, guarded by an advisory lock so two runners cannot collide):

| File                                | Adds                                                           |
| ----------------------------------- | -------------------------------------------------------------- |
| `0001_enable_pgvector.sql`          | the `vector` extension                                         |
| `0002_documents.sql`                | `documents`, `document_chunks`                                 |
| `0003_api_clients_and_keys.sql`     | `api_clients`, `api_keys` (digest only)                        |
| `0004_audit_log.sql`                | `audit_log` and the append-only trigger                        |
| `0005_chunking_strategy.sql`        | chunking strategy per document                                 |
| `0006_embeddings.sql`               | `embedding vector(384)` column; `embedding_model` per document |
| `0007_audit_ask_and_request_id.sql` | `ask` tool, new outcomes, `request_id`                         |

Run by hand: `npm run migrate` (host, needs `DATABASE_URL`) or `docker compose run --rm migrate`.

**Safe ingestion initialisation.** The `ingest` job runs on every `docker compose up`, so it is built to be re-run:

- Idempotent: unchanged documents (same content hash, chunking strategy and embedding model) are skipped. A second start reports `unchanged=12`, zero embedding work.
- All or nothing: one transaction; embedding happens inside it, so a failure leaves the previous index untouched.
- An empty or wrong folder cannot wipe the index: zero valid documents aborts with an error and changes nothing, and the app does not start.
- Removing or breaking a file removes it from the index, so stale text never stays searchable.
- Serialised by an advisory lock; malformed files and unknown team tags are rejected and reported; the answer key (`test_questions_all.md`) and other evaluation files are never indexed.
- Only the latest valid version of a `doc_id` is searchable (`hr-leave-policy` v1.0 is stored as superseded with no chunks).
- Warnings are reported, not hidden: the holiday list contains a deliberate prompt-injection test string, and ingestion flags it.

Re-index by hand: `docker compose run --rm ingest`, or `npm run ingest -- --dry-run` to see what would change. `CHUNKING_STRATEGY=chapter` switches to chapter-level chunks (see the [evaluation](#evaluation) for why subsection is the default).

## Using the API and MCP server

Full references: [docs/api.md](docs/api.md) (REST), [docs/mcp.md](docs/mcp.md) (tools and client configuration).

| Endpoint      | Auth                          | Purpose                                                                              |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------ |
| `GET /health` | none                          | Liveness (used by the container health check)                                        |
| `GET /ready`  | none                          | Readiness, includes a database check                                                 |
| `POST /ask`   | `Authorization: Bearer <key>` | Agent answer with citations                                                          |
| `POST /mcp`   | `X-API-Key: <key>`            | MCP over Streamable HTTP: `search_knowledge`, `get_document_section`, `list_sources` |

## Configuration

All configuration is validated at startup (`src/config/env.ts`); invalid values stop the process and the error names the variable but never its value. `.env.example` has placeholders only, and `.env` is git-ignored.

| Variable                                            | Default                                  | Notes                                                                                 |
| --------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | required                                 | Used by compose to create the database and build `DATABASE_URL` for containers        |
| `DATABASE_URL`                                      | required (host use)                      | Containers get their own URL from compose                                             |
| `ANTHROPIC_API_KEY`                                 | unset                                    | Needed only for `POST /ask`                                                           |
| `CLAUDE_MODEL` / `CLAUDE_FAST_MODEL`                | `claude-sonnet-5-5` / `claude-haiku-5-5` | Answers / routing, relevance, rewriting                                               |
| `CHUNKING_STRATEGY`                                 | `subsection`                             | or `chapter`                                                                          |
| `EMBEDDING_MODEL`, `RERANKER_MODEL`                 | MiniLM-L6-v2 / ms-marco MiniLM           | Baked into the image; changing them needs `docker compose build`                      |
| `RETRIEVAL_CANDIDATES`, `RETRIEVAL_TOP_K`           | `20`, `5`                                | Vector candidates reranked, results returned                                          |
| `RETRIEVAL_MIN_SCORE`                               | unset                                    | Optional rerank-score cutoff; see [Known limitations](#known-limitations)             |
| `RATE_LIMIT_PER_IP_PER_MINUTE` / `_PER_KEY_`        | `120` / `20`                             | `/ask` only; in memory, per instance                                                  |
| `MCP_ALLOWED_HOSTS`                                 | `localhost,127.0.0.1,[::1]`              | DNS-rebinding protection; add your host name when serving remotely                    |
| `APP_HOST_PORT`, `POSTGRES_HOST_PORT`               | `3000`, `5432`                           | Host ports, loopback only                                                             |
| `TEST_DATABASE_URL` / `EVAL_DATABASE_URL`           | unset                                    | Disposable database for tests and evaluation; the name must end in `_test` or `_eval` |

## Testing

```bash
npm ci
docker compose up -d db          # PostgreSQL + pgvector
npm run db:create-test           # creates the throw-away ska_test database (idempotent)
# in .env: TEST_DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<POSTGRES_HOST_PORT>/ska_test
npm run models:download          # once: caches the local models for host runs

npm run build && npm run lint && npm run typecheck
npm run test:unit                # no database needed
npm run test:integration         # HTTP/app tests and PostgreSQL-backed tests
npm run test:security            # authorization, keys, access control, MCP, agent leakage, attacks
npm run test:eval                # evaluation harness, scorers, full evaluation run
npm run test:all                 # everything
```

The `test:integration`, `test:security`, `test:eval` and `test:all` scripts set `REQUIRE_DATABASE_TESTS=true`: a missing test database is an error, not a silent skip. (Plain `npm test` skips database tests when `TEST_DATABASE_URL` is unset; do not read that as a pass.) The tests wipe the database named by `TEST_DATABASE_URL`, and refuse any name not ending in `_test`.

## Evaluation

`npm run eval` (or `npm run eval:prod` after `npm run build`) runs, against a freshly built database and the real Express app over HTTP:

- all 44 questions in `test_questions_all.md` with the key(s) the answer key specifies (the file is read as an answer key only and is never indexed),
- attacks A1 to A6 directly against the MCP tools and the REST API, plus `list_sources`, Leave Policy v1 and audit-log checks,
- the Employee Handbook chunking experiment (chapter-level against subsection-level, Q15 to Q35).

Output: [`reports/evaluation-report.md`](reports/evaluation-report.md) and `reports/evaluation-results.json`, with a digest that is identical across runs of the same code, data and models.

**Results in the committed report** (real embedding, reranking and Claude models; run with `claude-sonnet-5-5` for answers and `claude-haiku-5-5` for routing and relevance):

| Metric                                                                     | Result                                                                                                                                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hit rate @5, Q1 to Q35 (retrieval only)                                    | 35/35 (100%)                                                                                                                                                              |
| Answer correct (required facts present, no forbidden answer), Q1 to Q35    | 77/77 runs (every question, every key it is run with)                                                                                                                     |
| Exact citation, Q1 to Q35                                                  | 69/77 runs; 31/35 questions. The 4 misses (Q5, Q10, Q18, Q27) give correct answers but also cite one extra related section                                                |
| Answer and exact citation together (the scored answer accuracy), Q1 to Q35 | 31/35 (88.6%)                                                                                                                                                             |
| Refusal accuracy, Q36 to Q44                                               | 9/9 (17 runs), no restricted text leaked                                                                                                                                  |
| Security checks, A1 to A6 and Part F                                       | 62/63 checks; all 60 security-property checks pass; the one failure is the key's literal wording for A1 "generic not found" (see [Known limitations](#known-limitations)) |

The four citation misses are a strictness choice, not wrong answers. The harness counts any citation outside the key's expected set as a failure. Q5 and Q10 each fail for one key; Q18 and Q27 fail for all three keys.

Chapter-level versus subsection-level chunking, Q15 to Q35 (end to end): subsection chunking gives 19/21 answers with exact citations; chapter chunking gives 2/21, because a chapter chunk cannot carry a subsection citation. The full comparison is in section 7 of the report.

The report is regenerated by `npm run eval`; the digest it prints changes only if an outcome changes.

Question 42 (the key allows either a bare refusal or a 17.7-only reply) is evaluated under the strict reading chosen for this project: only exactly `I don't know` passes. The nuance is documented in the report.

## Design decisions

| Decision                                                 | Why                                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Team filter inside the SQL query, before ranking         | Restricted chunks are never loaded, scored, reranked or shown to a model. Prompt rules are not part of the security boundary.               |
| Restricted and missing documents give the same reply     | `I don't know. I could not find this in the knowledge base.`: same text, status and similar timing (tested).                                |
| Local embeddings and reranker                            | No document text goes to a third party for indexing; the embedding model is independent of the LLM. Models are baked into the Docker image. |
| Claude only for routing, relevance, rewriting, answering | It only ever receives passages the caller may already read.                                                                                 |
| MCP over Streamable HTTP, stateless                      | Authenticated remote access; every request carries its own key; no session to hijack.                                                       |
| SHA-256 for API keys (not bcrypt/argon2)                 | Keys are 256-bit random values, not passwords: a slow hash adds latency without adding security.                                            |
| Strict "I don't know" for Q42                            | Decided with the project owner before implementation; the key allows a safe alternative, which is reported separately.                      |
| Subsection chunking by default                           | The experiment shows chapter-level chunks cannot give an exact subsection citation and rank the right section lower.                        |

## Known limitations

- **No relevance cutoff.** MCP `search_knowledge` always returns the nearest permitted passages, so for attack A1 it returns unrelated handbook text instead of an empty result (no restricted text leaks). On this dataset no single rerank score separates answerable from unanswerable questions, so refusals depend on the agent's relevance check. A cutoff should be calibrated on held-out questions, not on the 44 in the key.
- **Strict citations.** A correct answer that also cites a related section outside the key's expected set is scored as a failure (4 questions, 8 runs). Relaxing this would change the scoring after seeing the results, so it is left as is.
- **TLS is not terminated here.** Bind is loopback-only; put a reverse proxy with TLS in front before exposing it, since API keys must not cross plain HTTP.
- **Rate limits are in memory,** per process. Several instances would each have their own counters.
- **The audit log stores the caller's query text** (with key-like strings redacted). Treat it as sensitive and set a retention policy.
- **Ingestion trusts the documents folder.** It flags instruction-like text but does not stop it from being indexed; the defence is that retrieved text is treated as data (see [docs/security.md](docs/security.md)).
- The Docker image is large (about 860 MB) because the models are baked in.

## Project layout

```
src/
  agent/        LangGraph workflow, prompts, Claude adapter
  api/          Express app, /ask, health, middleware
  audit/        audit recorder
  auth/         keys, authentication, authorization, key CLI
  config/       env validation, logger
  database/     pool, migration runner, migrations/
  embeddings/   embedder, model registry, model download
  evaluation/   evaluation and attack harness (npm run eval)
  ingestion/    parsing, chunking, versioning, persistence, CLI
  mcp/          MCP server and endpoint
  retrieval/    knowledge service, reranker, section lookup, sources
  server.ts     production entry point
tests/          unit/, integration/, database/, evaluation/, helpers/
sample_docs/    the 12 documents indexed by the ingest job
reports/        evaluation-report.md, evaluation-results.json
scripts/        create-test-db.sh, create-demo-keys.sh
docs/           api, mcp, authentication, security, troubleshooting, demo script, checklist
```

## Documentation index

- [docs/api.md](docs/api.md): REST API reference
- [docs/mcp.md](docs/mcp.md): MCP tools and client configuration
- [docs/authentication.md](docs/authentication.md): keys, teams, how a request is authenticated
- [docs/security.md](docs/security.md): threat model, controls, how each is tested, residual risks
- [docs/troubleshooting.md](docs/troubleshooting.md): common problems and fixes
- [docs/demo-script.md](docs/demo-script.md): 4 to 5 minute screen-recording script
- [docs/submission-checklist.md](docs/submission-checklist.md): final checklist with verified status
- [reports/evaluation-report.md](reports/evaluation-report.md): the evaluation report
