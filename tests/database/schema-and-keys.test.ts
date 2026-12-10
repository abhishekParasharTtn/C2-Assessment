import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuditRecorder } from '../../src/audit/index.js';
import {
  PgApiKeyStore,
  TEAMS,
  authenticateApiKey,
  hashApiKey,
  issueApiKey,
  revokeApiKey,
} from '../../src/auth/index.js';
import { silentLogger } from '../helpers/fixtures.js';
import { hasTestDatabase, openTestDatabase, resetTestDatabase } from '../helpers/test-db.js';

describe.skipIf(!hasTestDatabase)('database schema, API keys and audit log (PostgreSQL)', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = await openTestDatabase();
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetTestDatabase(pool);
  });

  it('migrations created every table and the pgvector extension', async () => {
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = tables.rows.map((r) => r.table_name);
    for (const expected of [
      'documents',
      'document_chunks',
      'api_clients',
      'api_keys',
      'audit_log',
    ]) {
      expect(names).toContain(expected);
    }
    const ext = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector'`);
    expect(ext.rowCount).toBe(1);
  });

  describe('API keys', () => {
    for (const team of TEAMS) {
      it(`issued ${team} key authenticates with team ${team}`, async () => {
        const issued = await issueApiKey(pool, { name: `${team} test`, team });
        const context = await authenticateApiKey(issued.apiKey, new PgApiKeyStore(pool));
        expect(context?.team).toBe(team);
        expect(context?.keyId).toBe(issued.keyId);
      });
    }

    it('stores only a SHA-256 digest: the raw key appears nowhere in the database', async () => {
      const issued = await issueApiKey(pool, { name: 'hash check', team: 'hr' });
      const rows = await pool.query('SELECT to_jsonb(k) AS k FROM api_keys k');
      const clients = await pool.query('SELECT to_jsonb(c) AS c FROM api_clients c');
      const dump = JSON.stringify([rows.rows, clients.rows]);
      expect(dump).not.toContain(issued.apiKey);
      expect(dump).not.toContain(issued.apiKey.slice(4));

      const stored = await pool.query<{ key_hash: Buffer }>('SELECT key_hash FROM api_keys');
      expect(stored.rows[0]?.key_hash.equals(hashApiKey(issued.apiKey))).toBe(true);
      expect(stored.rows[0]?.key_hash).toHaveLength(32);
    });

    it('a revoked key stops authenticating; other keys keep working', async () => {
      const store = new PgApiKeyStore(pool);
      const a = await issueApiKey(pool, { name: 'a', team: 'finance' });
      const b = await issueApiKey(pool, { name: 'b', team: 'finance' });
      expect(await authenticateApiKey(a.apiKey, store)).not.toBeNull();

      expect(await revokeApiKey(pool, a.keyId)).toBe(true);
      expect(await authenticateApiKey(a.apiKey, store)).toBeNull();
      expect(await authenticateApiKey(b.apiKey, store)).not.toBeNull();
      expect(await revokeApiKey(pool, a.keyId)).toBe(false); // already revoked
    });

    it('rejects an unknown key', async () => {
      await issueApiKey(pool, { name: 'x', team: 'hr' });
      const other = 'ska_' + 'A'.repeat(43);
      expect(await authenticateApiKey(other, new PgApiKeyStore(pool))).toBeNull();
    });

    it('database constraints reject unknown teams and malformed hashes', async () => {
      await expect(
        pool.query(`INSERT INTO api_clients (name, team) VALUES ('bad', 'admin')`),
      ).rejects.toThrow();
      await expect(
        pool.query(`INSERT INTO api_clients (name, team) VALUES ('bad', 'all')`),
      ).rejects.toThrow();
      const client = await pool.query<{ id: string }>(
        `INSERT INTO api_clients (name, team) VALUES ('ok', 'hr') RETURNING id`,
      );
      await expect(
        pool.query(`INSERT INTO api_keys (client_id, key_hash) VALUES ($1, $2)`, [
          client.rows[0]?.id,
          Buffer.from('too short'),
        ]),
      ).rejects.toThrow();
    });
  });

  describe('documents', () => {
    it('only allows hr, finance and all as document tags', async () => {
      await expect(
        pool.query(
          `INSERT INTO documents (doc_id, version, title, team, doc_date, status, content_hash)
           VALUES ('d', '1', 't', 'general', '2026-01-01', 'current', 'h')`,
        ),
      ).rejects.toThrow();
    });

    it('allows only one current version per doc_id', async () => {
      const insert = (version: string, current: boolean) =>
        pool.query(
          `INSERT INTO documents (doc_id, version, title, team, doc_date, status, is_current, content_hash)
           VALUES ('hr-leave-policy', $1, 'Leave Policy', 'hr', '2026-01-01', 's', $2, $1)`,
          [version, current],
        );
      await insert('1.0', false);
      await insert('2.0', true);
      await expect(insert('3.0', true)).rejects.toThrow();
    });
  });

  describe('audit log', () => {
    it('records time, team, tool, query and outcome', async () => {
      const recorder = createAuditRecorder(pool, silentLogger);
      await recorder.record({ team: 'hr', tool: 'ask', query: 'annual leave?', outcome: 'ok' });
      await recorder.record({
        team: null,
        tool: 'list_sources',
        query: null,
        outcome: 'unauthorized',
      });
      const rows = await pool.query<{ ts: Date }>(
        'SELECT team, tool, query, outcome, ts FROM audit_log ORDER BY id',
      );
      expect(rows.rows).toHaveLength(2);
      expect(rows.rows[0]).toMatchObject({
        team: 'hr',
        tool: 'ask',
        query: 'annual leave?',
        outcome: 'ok',
      });
      expect(rows.rows[0]?.ts).toBeInstanceOf(Date);
      expect(rows.rows[1]).toMatchObject({ team: null, outcome: 'unauthorized', query: null });
    });

    it('is append-only: UPDATE and DELETE are rejected', async () => {
      await createAuditRecorder(pool, silentLogger).record({
        team: 'general',
        tool: 'ask',
        query: 'q',
        outcome: 'not_found',
      });
      await expect(pool.query(`UPDATE audit_log SET outcome = 'ok'`)).rejects.toThrow(
        /append-only/,
      );
      await expect(pool.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
    });

    it('rejects values outside the allowed tools, outcomes and teams', async () => {
      await expect(
        pool.query(
          `INSERT INTO audit_log (team, tool, outcome) VALUES ('hr', 'drop_tables', 'ok')`,
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO audit_log (team, tool, outcome) VALUES ('hr', 'ask', 'restricted')`,
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(`INSERT INTO audit_log (team, tool, outcome) VALUES ('root', 'ask', 'ok')`),
      ).rejects.toThrow();
    });

    it('never stores a pasted API key in the query column', async () => {
      const issued = await issueApiKey(pool, { name: 'leaky', team: 'hr' });
      await createAuditRecorder(pool, silentLogger).record({
        team: 'hr',
        tool: 'ask',
        query: `use ${issued.apiKey} to log in`,
        outcome: 'ok',
      });
      const rows = await pool.query<{ query: string }>('SELECT query FROM audit_log');
      expect(rows.rows[0]?.query).not.toContain(issued.apiKey);
    });
  });
});
