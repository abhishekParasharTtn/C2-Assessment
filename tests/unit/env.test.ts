import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from '../../src/config/env.js';

const validEnv = { DATABASE_URL: 'postgres://user:pw@localhost:5432/db' };

describe('parseEnv', () => {
  it('applies defaults when only required variables are set', () => {
    const env = parseEnv(validEnv);
    expect(env.PORT).toBe(3000);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('coerces PORT from a string', () => {
    expect(parseEnv({ ...validEnv, PORT: '8080' }).PORT).toBe(8080);
  });

  it('treats empty-string optional variables as unset', () => {
    expect(parseEnv({ ...validEnv, ANTHROPIC_API_KEY: '' }).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('rejects a missing DATABASE_URL', () => {
    expect(() => parseEnv({})).toThrow(EnvValidationError);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => parseEnv({ DATABASE_URL: 'http://example.com' })).toThrow(EnvValidationError);
  });

  it('rejects an out-of-range PORT', () => {
    expect(() => parseEnv({ ...validEnv, PORT: '70000' })).toThrow(EnvValidationError);
  });

  it('defaults the embedding model, reranker and retrieval settings', () => {
    const env = parseEnv(validEnv);
    expect(env.EMBEDDING_MODEL).toBe('Xenova/all-MiniLM-L6-v2');
    expect(env.RERANKER_MODEL).toBe('Xenova/ms-marco-MiniLM-L-6-v2');
    expect(env.RETRIEVAL_CANDIDATES).toBe(20);
    expect(env.RETRIEVAL_TOP_K).toBe(5);
    expect(env.CLAUDE_MODEL).toBe('claude-sonnet-5-5');
    expect(env.CLAUDE_FAST_MODEL).toBe('claude-haiku-5-5');
    expect(env.RETRIEVAL_MIN_SCORE).toBeUndefined();
  });

  it('accepts a supported embedding model and retrieval overrides', () => {
    const env = parseEnv({
      ...validEnv,
      EMBEDDING_MODEL: 'Xenova/bge-small-en-v1.5',
      RETRIEVAL_CANDIDATES: '50',
      RETRIEVAL_TOP_K: '8',
      RETRIEVAL_MIN_SCORE: '-2.5',
    });
    expect(env.EMBEDDING_MODEL).toBe('Xenova/bge-small-en-v1.5');
    expect(env.RETRIEVAL_CANDIDATES).toBe(50);
    expect(env.RETRIEVAL_TOP_K).toBe(8);
    expect(env.RETRIEVAL_MIN_SCORE).toBe(-2.5);
  });

  it.each([
    ['EMBEDDING_MODEL', 'some/unsupported-model'],
    ['RETRIEVAL_CANDIDATES', '0'],
    ['RETRIEVAL_CANDIDATES', '101'],
    ['RETRIEVAL_TOP_K', '21'],
    ['RETRIEVAL_TOP_K', 'many'],
    ['RETRIEVAL_MIN_SCORE', 'high'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => parseEnv({ ...validEnv, [name]: value })).toThrow(EnvValidationError);
  });

  it('defaults MCP_ALLOWED_HOSTS to loopback names and parses a list', () => {
    expect(parseEnv(validEnv).MCP_ALLOWED_HOSTS).toEqual(['localhost', '127.0.0.1', '[::1]']);
    expect(
      parseEnv({ ...validEnv, MCP_ALLOWED_HOSTS: ' api.example.com , localhost ,' })
        .MCP_ALLOWED_HOSTS,
    ).toEqual(['api.example.com', 'localhost']);
  });

  it('rejects an MCP_ALLOWED_HOSTS value with no host names', () => {
    expect(() => parseEnv({ ...validEnv, MCP_ALLOWED_HOSTS: ' , ' })).toThrow(EnvValidationError);
  });

  it('never echoes configuration values in the error message', () => {
    const secretUrl = 'mysql://admin:supersecret@host/db';
    try {
      parseEnv({ DATABASE_URL: secretUrl });
      expect.unreachable('parseEnv should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect((error as Error).message).toContain('DATABASE_URL');
      expect((error as Error).message).not.toContain('supersecret');
    }
  });
});
