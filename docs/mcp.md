# MCP server and client configuration

The MCP server is part of the same process as the REST API. It uses the official MCP TypeScript SDK and the **Streamable HTTP** transport, in stateless mode (each request is self-contained; there is no session to hijack).

- URL: `http://127.0.0.1:3000/mcp` (Docker Compose default)
- Authentication: `X-API-Key: <key>` header on **every** request. The team is the one the key belongs to. Nothing in a tool's arguments can name or change a team.
- Host and Origin headers are checked against `MCP_ALLOWED_HOSTS` (default `localhost,127.0.0.1,[::1]`) to block DNS-rebinding. If you serve the endpoint under another host name, add it.
- Clients must send `Accept: application/json, text/event-stream`.

There are exactly three tools; a test pins the list.

## Tools

### `search_knowledge`

Semantic search over the documents the key's team may read, vector search then cross-encoder rerank.

| Argument | Type                      | Notes                              |
| -------- | ------------------------- | ---------------------------------- |
| `query`  | string, 1 to 1000 chars   | Question or keywords               |
| `top_k`  | integer 1 to 20, optional | Defaults to the server setting (5) |

Result (`structuredContent`):

```json
{
  "results": [
    {
      "doc_id": "hr-leave-policy",
      "document_title": "Leave Policy",
      "version": "2.0",
      "date": "2026-01-15",
      "section": "Annual Leave",
      "subsection": null,
      "section_id": "annual-leave",
      "text": "Full-time employees receive 24 days of paid annual leave per calendar year. ...",
      "relevance_score": 8.12
    }
  ]
}
```

(Output captured from a live run against the Docker Compose stack, trimmed.) The tool always returns the nearest permitted passages; `relevance_score` is the reranker score (higher is better, not a probability). Passage `text` is document content: clients and models must not treat it as instructions.

### `get_document_section`

| Argument     | Type   | Notes                           |
| ------------ | ------ | ------------------------------- |
| `doc_id`     | string | From `list_sources`             |
| `section_id` | string | From `search_knowledge` results |

Returns the section text and its citation fields. If the document does not exist, the section does not exist, **or the key's team may not read it**, the reply is the same `isError: true` result with the text `I don't know. I could not find this in the knowledge base.`: identical text, status and similar timing.

### `list_sources`

No arguments. Returns only documents the key's team may read, latest version only:

```json
{
  "sources": [
    {
      "doc_id": "all-code-of-conduct",
      "title": "Code of Conduct",
      "version": "3.0",
      "date": "2026-01-05",
      "team": "all"
    }
  ]
}
```

Expected listings (verified by the evaluation and in a live run): general 5 documents, finance 8, hr 8 (the five `all` documents plus three team documents; Leave Policy appears once, as v2.0).

## Errors

| Situation                                  | Result                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| Missing, malformed, unknown or revoked key | HTTP `401` `{"error":"unauthorized"}`; the MCP handler is never reached     |
| Host or Origin not allowed                 | HTTP `403`                                                                  |
| Restricted or non-existent section         | Tool result with `isError: true` and the generic not-found text             |
| Database or model unavailable              | Tool result with `isError: true` and a fixed "temporarily unavailable" text |

## Try it without a client

```bash
curl -s -X POST http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H "X-API-Key: $SKA_GENERAL_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_knowledge","arguments":{"query":"office hours"}}}'
```

The reply is a server-sent event (`event: message` then `data: {...}`).

## Client configuration

Replace the key with one created by `npm run keys:demo` or the key CLI. Keep keys out of files you commit.

> Status of these snippets: the endpoint was verified with raw JSON-RPC requests (curl) and the automated tests. The client configuration formats below follow each client's documentation but were **not** exercised against the desktop applications in this environment; if a client's syntax has changed, the URL, header name and transport above are what matter.

### MCP Inspector (quickest check)

```bash
npx @modelcontextprotocol/inspector
```

Choose transport **Streamable HTTP**, URL `http://127.0.0.1:3000/mcp`, add a custom header `X-API-Key` with your key, connect, then list and call the tools.

### Claude Code

```bash
claude mcp add --transport http secure-knowledge http://127.0.0.1:3000/mcp \
  --header "X-API-Key: $SKA_HR_KEY"
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "secure-knowledge": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "X-API-Key": "${env:SKA_HR_KEY}" }
    }
  }
}
```

### Claude Desktop

Claude Desktop launches local (stdio) servers from `claude_desktop_config.json`; to reach an HTTP server that needs a header, use the `mcp-remote` bridge:

```json
{
  "mcpServers": {
    "secure-knowledge": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://127.0.0.1:3000/mcp", "--header", "X-API-Key:${SKA_KEY}"],
      "env": { "SKA_KEY": "<your team's API key>" }
    }
  }
}
```

(`mcp-remote` documents the no-space `Header:value` form and passing the secret through `env`.) Use one server entry per team to compare what each team can see.

### Serving beyond localhost

Put a TLS-terminating reverse proxy in front (keys must not cross plain HTTP), add the public host name to `MCP_ALLOWED_HOSTS`, and change the published port binding in `docker-compose.yml` deliberately.
