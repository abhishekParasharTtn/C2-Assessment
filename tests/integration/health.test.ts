import request from 'supertest';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';

const logger = pino({ level: 'silent' });
const healthyDb = { query: () => Promise.resolve({ rows: [{ '?column?': 1 }] }) };
const downDb = { query: () => Promise.reject(new Error('connection refused to secret-host')) };

describe('health endpoints', () => {
  it('GET /health returns 200 without touching the database', async () => {
    const res = await request(createApp({ logger, db: downDb as never })).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /ready returns 200 when the database answers', async () => {
    const res = await request(createApp({ logger, db: healthyDb as never })).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /ready returns 503 without leaking error details when the database is down', async () => {
    const res = await request(createApp({ logger, db: downDb as never })).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'unavailable' });
    expect(JSON.stringify(res.body)).not.toContain('secret-host');
  });

  it('sets a request id and does not advertise the framework', async () => {
    const res = await request(createApp({ logger, db: healthyDb as never })).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('returns a generic JSON 404 for unknown routes', async () => {
    const res = await request(createApp({ logger, db: healthyDb as never })).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
  });
});
