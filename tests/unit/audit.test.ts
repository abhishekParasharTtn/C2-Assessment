import { describe, expect, it, vi } from 'vitest';
import { createAuditRecorder, sanitizeQuery } from '../../src/audit/index.js';
import { generateApiKey } from '../../src/auth/index.js';
import { silentLogger } from '../helpers/fixtures.js';

describe('sanitizeQuery', () => {
  it('keeps normal questions and section slugs intact', () => {
    expect(sanitizeQuery('What are the office hours?')).toBe('What are the office hours?');
    expect(sanitizeQuery('5-3-working-from-another-location')).toBe(
      '5-3-working-from-another-location',
    );
  });

  it('passes null through', () => {
    expect(sanitizeQuery(null)).toBeNull();
  });

  it('redacts our API keys wherever they appear', () => {
    const key = generateApiKey();
    const clean = sanitizeQuery(`my key is ${key}, please use it`);
    expect(clean).not.toContain(key);
    expect(clean).not.toContain(key.slice(4, 20));
    expect(clean).toContain('[REDACTED]');
  });

  it('redacts Anthropic-style keys and long opaque tokens', () => {
    expect(sanitizeQuery('sk-ant-api03-abcdefghijklmnop')).toBe('[REDACTED]');
    expect(sanitizeQuery(`token ${'a1b2c3d4'.repeat(8)}`)).toBe('token [REDACTED]');
  });

  it('caps the stored length', () => {
    expect(sanitizeQuery('x '.repeat(5000))?.length).toBeLessThanOrEqual(1000);
  });
});

describe('createAuditRecorder', () => {
  it('inserts the sanitised entry with parameterised SQL and no key material', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const key = generateApiKey();
    await createAuditRecorder({ query } as never, silentLogger).record({
      team: 'finance',
      tool: 'ask',
      query: `salary bands ${key}`,
      outcome: 'not_found',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO audit_log');
    expect(sql).not.toContain('salary');
    expect(params[0]).toBe('finance');
    expect(params[1]).toBe('ask');
    expect(params[3]).toBe('not_found');
    expect(JSON.stringify(params)).not.toContain(key);
  });

  it('does not throw when the write fails, and logs without the query text', async () => {
    const lines: string[] = [];
    const { pino } = await import('pino');
    const logger = pino({ level: 'error' }, { write: (line: string) => void lines.push(line) });
    const query = vi.fn().mockRejectedValue(new Error('insert failed'));
    await expect(
      createAuditRecorder({ query } as never, logger).record({
        team: 'hr',
        tool: 'search_knowledge',
        query: 'secret restricted question text',
        outcome: 'ok',
      }),
    ).resolves.toBeUndefined();
    expect(lines.join('')).toContain('failed to write audit log entry');
    expect(lines.join('')).not.toContain('secret restricted question text');
  });
});
