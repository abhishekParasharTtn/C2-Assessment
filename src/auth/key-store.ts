import type { Database } from '../database/pool.js';
import { generateApiKey, hashApiKey } from './api-key.js';
import { parseTeam, type Team } from './authorization.js';

export interface ApiKeyRecord {
  keyId: string;
  clientId: string;
  /** Raw value from storage; validated by authenticateApiKey, never trusted blindly. */
  team: string;
  revokedAt: Date | null;
}

export interface ApiKeyStore {
  findByHash(hash: Buffer): Promise<ApiKeyRecord | null>;
}

interface KeyRow {
  key_id: string;
  client_id: string;
  team: string;
  revoked_at: Date | null;
}

export class PgApiKeyStore implements ApiKeyStore {
  constructor(private readonly db: Pick<Database, 'query'>) {}

  /** One indexed lookup by digest. Unknown and revoked keys take the same path. */
  async findByHash(hash: Buffer): Promise<ApiKeyRecord | null> {
    const result = await this.db.query<KeyRow>(
      `SELECT k.id AS key_id, k.client_id, c.team, k.revoked_at
         FROM api_keys k
         JOIN api_clients c ON c.id = k.client_id
        WHERE k.key_hash = $1`,
      [hash],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      keyId: row.key_id,
      clientId: row.client_id,
      team: row.team,
      revokedAt: row.revoked_at,
    };
  }
}

export interface IssuedApiKey {
  clientId: string;
  keyId: string;
  /** The raw key. Returned exactly once; only its SHA-256 digest is persisted. */
  apiKey: string;
}

/** Creates a client in `team` plus one key for it. */
export async function issueApiKey(
  db: Pick<Database, 'query'>,
  params: { name: string; team: Team },
): Promise<IssuedApiKey> {
  if (parseTeam(params.team) === null) throw new Error('unknown team');
  const apiKey = generateApiKey();
  const result = await db.query<{ key_id: string; client_id: string }>(
    `WITH client AS (
       INSERT INTO api_clients (name, team) VALUES ($1, $2) RETURNING id
     )
     INSERT INTO api_keys (client_id, key_hash)
     SELECT id, $3 FROM client
     RETURNING id AS key_id, client_id`,
    [params.name, params.team, hashApiKey(apiKey)],
  );
  const row = result.rows[0];
  if (!row) throw new Error('failed to issue API key');
  return { clientId: row.client_id, keyId: row.key_id, apiKey };
}

/** Revokes a key. Returns false if it does not exist or was already revoked. */
export async function revokeApiKey(db: Pick<Database, 'query'>, keyId: string): Promise<boolean> {
  const result = await db.query(
    'UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
    [keyId],
  );
  return (result.rowCount ?? 0) > 0;
}
