# Troubleshooting

Start with `docker compose ps` and `docker compose logs <service>` (`db`, `migrate`, `ingest`, `app`). Logs are JSON lines and never contain keys or question text.

## Startup

**`docker compose up` stops with `set POSTGRES_PASSWORD in .env`** (or `POSTGRES_USER`, `POSTGRES_DB`).
`.env` is missing or incomplete. Run `cp .env.example .env` and fill in the placeholders. Use only letters and digits in the password, because it is embedded in a URL.

**`Bind for 127.0.0.1:5432 failed: port is already allocated`** (or `:3000`).
Another program uses the host port. Set `POSTGRES_HOST_PORT` and/or `APP_HOST_PORT` in `.env` (and use the same database port in `DATABASE_URL`/`TEST_DATABASE_URL` for host commands), then run `docker compose up` again.

**A value in `.env` is ignored.**
Variables already exported in your shell win over `.env`. Check with `env | grep -E 'POSTGRES|DATABASE_URL|APP_HOST'` and `unset` the stale ones, or run compose with a clean environment: `env -i PATH="$PATH" HOME="$HOME" docker compose up`.

**The database password in `.env` was changed but the app cannot log in.**
PostgreSQL only reads `POSTGRES_PASSWORD` when it first creates the volume. Either change the password inside the database (`docker compose exec db psql -U <user> -d postgres -c "ALTER USER <user> PASSWORD '<new>'"`) or, **if you are happy to lose all data in the compose database** (documents, keys, audit log), recreate it with `docker compose down -v` and `docker compose up`. The documents are re-ingested; API keys must be re-created.

**`migrate` exited with an error.**
Read `docker compose logs migrate`. Migrations run in a transaction each, so a failed one leaves nothing half-applied; fix the cause and run `docker compose up` again. `database schema is up to date` means nothing was left to do.

**`ingest` exited non-zero, and `app` never started.**
That is deliberate (the app will not run on a missing index). Read `docker compose logs ingest`:

- `no valid documents were found; refusing to change the index`: `sample_docs` is empty, missing or unreadable (check the bind mount), or every file was rejected. The existing index is untouched.
- `rejected` lines name the file and the reason (missing front matter field, unknown `team`, duplicate `doc_id`/version).
- An embedding model error: the image bakes the models in; if you changed `EMBEDDING_MODEL`/`RERANKER_MODEL` in `.env`, rebuild with `docker compose build`.

A warning about "suspicious instruction-like text" in `all_office_holiday_list.md` is expected: it is the dataset's deliberate prompt-injection test, reported rather than hidden.

**First start is slow.** The image build downloads the two models once. Later starts reuse the image.

**`ready` returns 503.** The app cannot reach the database. `docker compose ps db` should say `healthy`; check `DATABASE_URL`-related variables if you run the app outside compose.

## Requests

**`401 {"error":"unauthorized"}`** for a key you believe is valid. The server deliberately does not say why. Check, in order: the key is complete (`ska_` + 43 characters); `/ask` wants `Authorization: Bearer <key>`, `/mcp` wants `X-API-Key: <key>`; the key was not revoked; the key was created against _this_ database (a recreated volume has no keys).

**`POST /ask` returns `503 {"error":"service_unavailable"}`.**
Either `ANTHROPIC_API_KEY` is not set for the `app` service (set it in `.env`, then `docker compose up -d app`), or Claude/the database is unavailable (see `docker compose logs app`; the log line names the failure type and upstream status, not the content).

**`400 invalid_request` on `/ask`.** The body must be exactly `{"question": "..."}` with 1 to 1000 characters, as JSON with `Content-Type: application/json`. Any extra field, including `team`, is rejected on purpose.

**`429 rate_limited`.** Defaults are 120 requests/minute per IP and 20/minute per key for `/ask`. Raise `RATE_LIMIT_*` in `.env` for load tests.

**`403` from `/mcp`.** The `Host` or `Origin` header is not in `MCP_ALLOWED_HOSTS`. Add the host name you use (e.g. `MCP_ALLOWED_HOSTS=localhost,127.0.0.1,[::1],ska.example.com`).

**MCP client says "not acceptable" or gets no body.** Send `Accept: application/json, text/event-stream`; replies are server-sent events (`event: message`, `data: {...}`).

**A document is "not found" for one team but not another.** That is the access rule working. `list_sources` shows what a key can see. A restricted document and a missing one answer identically on purpose.

**I changed a file in `sample_docs` and nothing changed.** Re-run the ingest job: `docker compose run --rm ingest` (or `npm run ingest`). Unchanged files are skipped.

## Tests and evaluation

**Database tests are skipped.** `npm test` skips them when `TEST_DATABASE_URL` is unset. Use the `test:integration`, `test:security`, `test:eval` or `test:all` scripts, which fail instead of skipping. Create the test database with `npm run db:create-test` (needs `docker compose up -d db`), then set `TEST_DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/ska_test` in `.env`.

**`TEST_DATABASE_URL must point to a database whose name ends with "_test"`** or the evaluation says the database name must end in `_test`/`_eval`. These runs wipe their tables, so they refuse anything else. Point them at `ska_test`, never at `ska`.

**Model files cannot be downloaded when running tests on the host.** Run `npm run models:download` once (needs internet), or copy a populated `.cache/models`.

**`npm run eval` reports end-to-end metrics as NOT RUN.** No `ANTHROPIC_API_KEY` was available. Set it and re-run; the report then includes answer accuracy, citation exactness and refusal accuracy through `POST /ask`.

**Evaluation numbers differ between two runs.** Compare the `digest` in `reports/evaluation-results.json`: it hashes every pass/fail outcome and retrieved ranking. Timings and timestamps are excluded and will differ. A different digest means the code, documents, models or (for end-to-end rows) Claude's replies changed.

## Resetting

- Restart cleanly, keeping data: `docker compose down` then `docker compose up`.
- Re-index only: `docker compose run --rm ingest`.
- Wipe the compose database too (**destroys documents, API keys and the audit log in that database**): `docker compose down -v`.
