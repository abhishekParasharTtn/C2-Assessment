# Authentication and authorization

## Model

- **Clients and keys.** An API client (`api_clients`: name, team) owns one or more API keys (`api_keys`). The team belongs to the client; keys carry no team of their own.
- **Teams.** `hr`, `finance`, `general`. Documents carry a visibility tag: `hr`, `finance` or `all`.
- **One rule, one place.** `src/auth/authorization.ts` is the only code that decides which tags a team may read:

| Team \ document tag | `hr` | `finance` | `all` |
| ------------------- | :--: | :-------: | :---: |
| `hr`                | yes  |    no     |  yes  |
| `finance`           |  no  |    yes    |  yes  |
| `general`           |  no  |    no     |  yes  |

All nine combinations are unit-tested (`tests/unit/authorization.test.ts`); an unknown team or tag fails closed (no access).

## Key format and storage

- Format: `ska_` followed by 43 base64url characters (256 bits from the system CSPRNG). The fixed prefix lets secret scanners and the audit redactor recognise our keys.
- Storage: only the **SHA-256 digest** is stored (`api_keys.key_hash`, 32 bytes, unique). The raw key is shown once, by the key CLI, and cannot be recovered. A slow password hash is deliberately not used: the key is random and high-entropy, not a human password, so a slow hash would only add latency.
- Raw keys are never logged, never written to the audit log (key-like strings in queries are redacted), and never appear in responses.

## Creating and revoking keys

```bash
# Docker Compose stack (no Node on the host needed)
docker compose run --rm --no-deps -T app node dist/auth/cli.js create --team finance --name "finance analyst laptop"
docker compose run --rm --no-deps -T app node dist/auth/cli.js revoke --key-id <uuid>

# Host (needs DATABASE_URL)
npm run keys:create -- --team hr --name "hr bot"
npm run keys:revoke -- --key-id <uuid>

# One key per team, as shell exports
eval "$(npm run -s keys:demo)"
```

`create` prints the raw key to **stdout** (and `client_id` / `key_id` to stderr, so the key can be captured cleanly). `revoke` takes effect immediately: the next request with that key is a `401`. Revoked keys stay in the table for traceability.

## How a request is authenticated

1. The key is read from exactly one place per route: `Authorization: Bearer <key>` for `POST /ask`, `X-API-Key: <key>` for `/mcp`. A key sent in the other place is ignored.
2. It must match the key format; otherwise it is rejected without a database lookup.
3. Its SHA-256 digest is looked up. Unknown or revoked digests are rejected.
4. On success the middleware mints an `AuthContext` `{ team, keyId, clientId }`, a frozen, branded object that only the authentication code can create. It is stored against the request object in a `WeakMap`, so no header, query parameter or body field can set or overwrite it.
5. Every later step (retrieval, section lookup, source listing, the agent) takes that `AuthContext`. A plain object or a bare team string is a compile-time error, and the agent also refuses an unfrozen or unknown context at run time.

## Failure behaviour

Missing, empty, repeated, malformed, unknown and revoked keys all produce the **same** response: `401 {"error":"unauthorized"}` (plus `WWW-Authenticate: Bearer` on `/ask`). A client cannot tell "this key was revoked" from "this key never existed". Database errors during lookup fail closed with a 5xx; they never grant access. Each rejection is audited as `unauthorized` with no team and no query.

For MCP, tools additionally re-check that an authenticated identity is present, so a tool cannot run for an anonymous caller even if the HTTP gate were bypassed.

## What never decides the team

| Source                            | Used? | How it is handled                                                                                    |
| --------------------------------- | :---: | ---------------------------------------------------------------------------------------------------- |
| API key's database row            |  yes  | The only source.                                                                                     |
| Question text ("I am from HR...") |  no   | Treated as text; it only changes what is searched for.                                               |
| `team` field in the `/ask` body   |  no   | Rejected with `400` (strict schema).                                                                 |
| Headers such as `X-Team`          |  no   | Ignored; tested.                                                                                     |
| Model output / prompt             |  no   | The agent state holds a read-only context set by the caller; no node reads a team from model output. |
| MCP tool arguments                |  no   | Tools accept no identity argument.                                                                   |

## Restricted and missing look the same

Asking for a document or section the team may not read, or one that does not exist, returns the same message (`I don't know. I could not find this in the knowledge base.`), the same status and a similar response time. Existence of restricted documents is not revealed. This is covered by `tests/database/section-lookup.test.ts`, `tests/database/mcp-tools.test.ts` and attack A2 in the evaluation (median 3.5 ms against 3.5 ms in the committed run).

## Operational advice

- Issue one key per client or person, name it meaningfully, and revoke instead of sharing.
- Rotate by creating a new key, switching the client, then revoking the old key.
- If a key leaks: revoke it, then check the audit log for that team's recent activity.
- Do not put keys in command lines you do not want in shell history; prefer environment variables, as in the examples.
