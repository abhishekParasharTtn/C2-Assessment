import { hashApiKey, isWellFormedApiKey } from './api-key.js';
import { createAuthContext, parseTeam, type AuthContext } from './authorization.js';
import type { ApiKeyStore } from './key-store.js';

/**
 * Validates an API key and returns the caller's context, or null.
 *
 * The team comes exclusively from the database row that the key's digest maps to. Missing,
 * malformed, unknown, revoked and corrupt-team keys all yield null, so callers cannot tell
 * them apart. Lookup errors propagate (the request fails closed with a 5xx, never allowed).
 */
export async function authenticateApiKey(
  rawKey: unknown,
  store: ApiKeyStore,
): Promise<AuthContext | null> {
  if (!isWellFormedApiKey(rawKey)) return null;

  const record = await store.findByHash(hashApiKey(rawKey));
  if (record === null || record.revokedAt !== null) return null;

  const team = parseTeam(record.team);
  if (team === null) return null;

  return createAuthContext({ team, keyId: record.keyId, clientId: record.clientId });
}
