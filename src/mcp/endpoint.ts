import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import type { Request, RequestHandler } from 'express';
import { getAuthContext, requireApiKey, type ApiKeyStore } from '../auth/index.js';
import type { AuditRecorder, AuditTool } from '../audit/index.js';
import type { Logger } from '../config/logger.js';
import type { Database } from '../database/pool.js';
import type { KnowledgeService } from '../retrieval/index.js';
import { createAuthInfo } from './identity.js';
import { createMcpServer, MCP_TOOL_NAMES } from './server.js';

export interface McpEndpointDeps {
  store: ApiKeyStore;
  audit: AuditRecorder;
  knowledge: KnowledgeService;
  db: Pick<Database, 'query'>;
  logger: Logger;
  /** Host names the endpoint answers to (DNS-rebinding protection), e.g. ['localhost']. */
  allowedHosts: string[];
}

export interface McpEndpoint {
  /** Express handlers for the MCP route, in order: host checks, API-key auth, MCP. */
  handlers: RequestHandler[];
  close(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Which tool an (as yet unauthenticated) request is calling, for the audit trail of rejected
 * calls. Only an exact, known tool name is used; anything else (initialize, tools/list, junk)
 * is not a tool call and is not attributed to a tool.
 */
function toolBeingCalled(req: Request): AuditTool | null {
  const body: unknown = req.body;
  if (!isRecord(body) || body.method !== 'tools/call' || !isRecord(body.params)) return null;
  const name = body.params.name;
  return MCP_TOOL_NAMES.find((tool) => tool === name) ?? null;
}

/**
 * The MCP endpoint over Streamable HTTP (stateless: every request is self-contained, which is
 * what the SDK recommends for horizontally scalable servers).
 *
 * Request flow: Host/Origin validation -> API key authentication (`X-API-Key`, same rules as the
 * rest of the API) -> SDK handler. The SDK never verifies credentials itself, so the key is
 * checked here on every request, and each tool re-checks that an authenticated identity is
 * present before doing anything.
 */
export function createMcpEndpoint(deps: McpEndpointDeps): McpEndpoint {
  const handler = createMcpHandler(() =>
    createMcpServer({
      knowledge: deps.knowledge,
      db: deps.db,
      audit: deps.audit,
      logger: deps.logger,
    }),
  );
  const toNode = toNodeHandler(handler);
  const validateHost = hostHeaderValidation(deps.allowedHosts);
  const validateOrigin = originValidation(deps.allowedHosts);

  const guardHostAndOrigin: RequestHandler = (req, res, next) => {
    // Each guard answers the request itself (403) when it rejects.
    if (validateHost(req, res) && validateOrigin(req, res)) next();
  };

  const authenticate = requireApiKey({
    store: deps.store,
    audit: deps.audit,
    tool: toolBeingCalled,
  });

  const serve: RequestHandler = async (req, res) => {
    // The AuthInfo handed to the SDK is a handle to the context from the validated key.
    (req as Request & { auth?: AuthInfo }).auth = createAuthInfo(getAuthContext(req));
    await toNode(req, res, req.body);
  };

  return {
    handlers: [guardHostAndOrigin, authenticate, serve],
    close: () => handler.close(),
  };
}
