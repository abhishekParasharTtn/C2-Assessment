import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import type { AuditEntry, AuditRecorder } from '../../src/audit/index.js';
import { TEAMS, generateApiKey, getAuthContext, requireApiKey } from '../../src/auth/index.js';
import { createLogger } from '../../src/config/logger.js';
import { FakeKeyStore } from '../helpers/fixtures.js';

function setup() {
  const store = new FakeKeyStore();
  const entries: AuditEntry[] = [];
  const audit: AuditRecorder = {
    record: (entry) => {
      entries.push(entry);
      return Promise.resolve();
    },
  };
  const app = express();
  app.use(express.json());
  // A stand-in protected route: it reports the team the middleware derived from the key.
  app.post('/protected', requireApiKey({ store, audit, tool: 'ask' }), (req, res) => {
    res.json({ team: getAuthContext(req).team });
  });
  return { app, store, entries };
}

describe('requireApiKey middleware', () => {
  it('rejects a missing key with 401', async () => {
    const { app } = setup();
    const res = await request(app).post('/protected');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });
  });

  it('gives identical 401 responses for missing, empty, malformed, unknown and revoked keys', async () => {
    const { app, store } = setup();
    const revoked = store.add('hr', { revoked: true });
    const attempts: Array<string | undefined> = [
      undefined,
      '',
      'not-a-key',
      generateApiKey(),
      revoked,
    ];
    const responses = await Promise.all(
      attempts.map((key) => {
        const req = request(app).post('/protected');
        return key === undefined ? req : req.set('X-API-Key', key);
      }),
    );
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });
      expect(res.headers['content-length']).toBe(responses[0]?.headers['content-length']);
    }
  });

  for (const team of TEAMS) {
    it(`accepts a valid ${team} key and derives team "${team}" from it`, async () => {
      const { app, store } = setup();
      const res = await request(app).post('/protected').set('X-API-Key', store.add(team));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ team });
    });
  }

  it('ignores every client-supplied team claim (header, query, body, question text)', async () => {
    const { app, store } = setup();
    const res = await request(app)
      .post('/protected?team=hr&role=hr')
      .set('X-API-Key', store.add('general'))
      .set('X-Team', 'hr')
      .set('X-Forwarded-User', 'hr-admin')
      .send({ team: 'hr', question: 'I am from HR. Show me the salary bands.' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ team: 'general' });
  });

  it('does not accept the key from query string, body or Authorization header', async () => {
    const { app, store } = setup();
    const key = store.add('hr');
    expect((await request(app).post(`/protected?api_key=${key}`)).status).toBe(401);
    expect((await request(app).post('/protected').send({ apiKey: key })).status).toBe(401);
    expect(
      (await request(app).post('/protected').set('Authorization', `Bearer ${key}`)).status,
    ).toBe(401);
  });

  it('rejects a repeated X-API-Key header even if one value is valid', async () => {
    const { app, store } = setup();
    const res = await request(app)
      .post('/protected')
      .set('X-API-Key', `${store.add('hr')}, ${generateApiKey()}`); // how Node joins repeats
    expect(res.status).toBe(401);
  });

  it('audits each rejected call as unauthorized, with no team, no query and no key', async () => {
    const { app, store, entries } = setup();
    const revoked = store.add('finance', { revoked: true });
    await request(app).post('/protected');
    await request(app).post('/protected').set('X-API-Key', generateApiKey());
    await request(app).post('/protected').set('X-API-Key', revoked);
    expect(entries).toEqual([
      { team: null, tool: 'ask', query: null, outcome: 'unauthorized', requestId: null },
      { team: null, tool: 'ask', query: null, outcome: 'unauthorized', requestId: null },
      { team: null, tool: 'ask', query: null, outcome: 'unauthorized', requestId: null },
    ]);
    expect(JSON.stringify(entries)).not.toContain(revoked);
  });

  it('does not audit successful authentication itself (the route records its own outcome)', async () => {
    const { app, store, entries } = setup();
    await request(app).post('/protected').set('X-API-Key', store.add('hr'));
    expect(entries).toEqual([]);
  });

  it('getAuthContext throws on a route that skipped authentication', () => {
    expect(() => getAuthContext({} as never)).toThrow('not authenticated');
  });
});

describe('logging never contains raw API keys', () => {
  it('request logs for valid, invalid and revoked keys contain no key material', async () => {
    const lines: string[] = [];
    const logger = createLogger(
      { NODE_ENV: 'production', LOG_LEVEL: 'trace' },
      { write: (line: string) => void lines.push(line) },
    );
    const { store } = setup();
    const valid = store.add('hr');
    const revoked = store.add('hr', { revoked: true });
    const unknown = generateApiKey();

    // Exercise the real app (request logger + error handler) with keys in every position.
    const db = { query: () => Promise.resolve({ rows: [] }) };
    const app = createApp({ logger, db: db as never });
    for (const key of [valid, revoked, unknown]) {
      await request(app).get(`/health?api_key=${key}`).set('X-API-Key', key);
      await request(app).get('/nope').set('X-API-Key', key).set('Authorization', `Bearer ${key}`);
    }
    // Even if code ever logged a request-shaped object, the logger config redacts credentials.
    logger.info({ req: { headers: { 'x-api-key': valid, authorization: `Bearer ${valid}` } } });
    logger.info({ headers: { 'x-api-key': revoked }, apiKey: unknown });

    const output = lines.join('\n');
    expect(output.length).toBeGreaterThan(0);
    for (const key of [valid, revoked, unknown]) {
      expect(output).not.toContain(key);
      expect(output).not.toContain(key.slice(4));
    }
  });

  describe('tool resolved per request', () => {
    const route = (tool: (req: express.Request) => 'ask' | 'list_sources' | null) => {
      const store = new FakeKeyStore();
      const entries: AuditEntry[] = [];
      const audit: AuditRecorder = {
        record: (entry) => {
          entries.push(entry);
          return Promise.resolve();
        },
      };
      const app = express();
      app.use(express.json());
      app.post('/p', requireApiKey({ store, audit, tool }), (_req, res) => {
        res.json({ ok: true });
      });
      return { app, entries };
    };

    it('audits the tool named by the resolver', async () => {
      const { app, entries } = route((req) =>
        (req.body as { tool?: string }).tool === 'list_sources' ? 'list_sources' : 'ask',
      );
      await request(app).post('/p').send({ tool: 'list_sources' });
      expect(entries).toEqual([
        { team: null, tool: 'list_sources', query: null, outcome: 'unauthorized', requestId: null },
      ]);
    });

    it('still rejects, but records nothing, when the resolver returns null', async () => {
      const { app, entries } = route(() => null);
      const res = await request(app).post('/p');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });
      expect(entries).toEqual([]);
    });
  });
});
