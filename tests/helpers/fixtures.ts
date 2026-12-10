import { pino } from 'pino';
import {
  createAuthContext,
  generateApiKey,
  hashApiKey,
  type ApiKeyRecord,
  type ApiKeyStore,
  type Team,
} from '../../src/auth/index.js';

export const silentLogger = pino({ level: 'silent' });

export function contextFor(team: Team) {
  return createAuthContext({ team, keyId: `key-${team}`, clientId: `client-${team}` });
}

/** In-memory ApiKeyStore for unit tests: maps key digests to records. */
export class FakeKeyStore implements ApiKeyStore {
  private readonly records = new Map<string, ApiKeyRecord>();
  lookups = 0;

  add(team: string, options: { revoked?: boolean } = {}): string {
    const rawKey = generateApiKey();
    this.records.set(hashApiKey(rawKey).toString('hex'), {
      keyId: `key-${this.records.size + 1}`,
      clientId: `client-${this.records.size + 1}`,
      team,
      revokedAt: options.revoked ? new Date() : null,
    });
    return rawKey;
  }

  findByHash(hash: Buffer): Promise<ApiKeyRecord | null> {
    this.lookups += 1;
    return Promise.resolve(this.records.get(hash.toString('hex')) ?? null);
  }
}
