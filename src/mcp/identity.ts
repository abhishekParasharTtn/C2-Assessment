import type { AuthInfo } from '@modelcontextprotocol/server';
import type { AuthContext } from '../auth/authorization.js';

/**
 * Carries the authenticated caller from the HTTP layer into MCP tool handlers.
 *
 * The SDK passes `AuthInfo` through untouched ("never populated from headers"), but its shape is
 * OAuth-oriented and cannot hold our team. So the `AuthInfo` handed to the SDK is only a handle:
 * the real `AuthContext` lives in this module-private WeakMap keyed by that exact object. A tool
 * can therefore only obtain a team through an `AuthInfo` that this module created after an API
 * key was validated. A look-alike object, or no object at all, resolves to null.
 */
const contexts = new WeakMap<AuthInfo, AuthContext>();

export function createAuthInfo(context: AuthContext): AuthInfo {
  const info: AuthInfo = Object.freeze({
    // Non-secret key id, not the key itself: the raw API key is never kept past validation.
    token: context.keyId,
    clientId: context.clientId,
    scopes: Object.freeze([]) as unknown as string[],
  });
  contexts.set(info, context);
  return info;
}

/** The caller's context, or null when `authInfo` was not issued by `createAuthInfo`. */
export function resolveAuthContext(authInfo: AuthInfo | undefined): AuthContext | null {
  return authInfo === undefined ? null : (contexts.get(authInfo) ?? null);
}
