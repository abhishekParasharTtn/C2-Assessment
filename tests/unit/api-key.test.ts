import { describe, expect, it } from 'vitest';
import {
  TEAMS,
  authenticateApiKey,
  generateApiKey,
  hashApiKey,
  isWellFormedApiKey,
} from '../../src/auth/index.js';
import { FakeKeyStore } from '../helpers/fixtures.js';

describe('API key generation and hashing', () => {
  it('generates well-formed, unique, high-entropy keys', () => {
    const keys = new Set(Array.from({ length: 200 }, () => generateApiKey()));
    expect(keys.size).toBe(200);
    for (const key of keys) {
      expect(isWellFormedApiKey(key)).toBe(true);
      expect(key).toMatch(/^ska_[A-Za-z0-9_-]{43}$/);
    }
  });

  it('hashes to a deterministic 32-byte digest that does not contain the key', () => {
    const key = generateApiKey();
    const digest = hashApiKey(key);
    expect(digest).toHaveLength(32);
    expect(hashApiKey(key).equals(digest)).toBe(true);
    expect(hashApiKey(generateApiKey()).equals(digest)).toBe(false);
    expect(digest.toString('utf8')).not.toContain(key);
    expect(digest.toString('hex')).not.toContain(key);
  });

  it.each([
    '',
    'ska_',
    'ska_short',
    `ska_${'a'.repeat(44)}`,
    `xxx_${'a'.repeat(43)}`,
    `ska_${'a'.repeat(42)}!`,
    ` ska_${'a'.repeat(43)}`,
    `ska_${'a'.repeat(43)}\n`,
    undefined,
    null,
    42,
    ['x'],
  ])('rejects malformed key %j', (value) => {
    expect(isWellFormedApiKey(value)).toBe(false);
  });
});

describe('authenticateApiKey', () => {
  for (const team of TEAMS) {
    it(`returns a ${team} context for a valid ${team} key`, async () => {
      const store = new FakeKeyStore();
      const context = await authenticateApiKey(store.add(team), store);
      expect(context?.team).toBe(team);
    });
  }

  it('returns null for an unknown key', async () => {
    const store = new FakeKeyStore();
    store.add('hr');
    expect(await authenticateApiKey(generateApiKey(), store)).toBeNull();
  });

  it('returns null for a revoked key', async () => {
    const store = new FakeKeyStore();
    const key = store.add('hr', { revoked: true });
    expect(await authenticateApiKey(key, store)).toBeNull();
  });

  it('returns null (fails closed) when storage holds an unknown team', async () => {
    const store = new FakeKeyStore();
    expect(await authenticateApiKey(store.add('admin'), store)).toBeNull();
    expect(await authenticateApiKey(store.add('all'), store)).toBeNull();
    expect(await authenticateApiKey(store.add('HR'), store)).toBeNull();
  });

  it('does not touch storage for malformed input', async () => {
    const store = new FakeKeyStore();
    for (const bad of [undefined, '', 'nope', 123, ['a']]) {
      expect(await authenticateApiKey(bad, store)).toBeNull();
    }
    expect(store.lookups).toBe(0);
  });

  it('propagates storage errors instead of allowing access', async () => {
    const failing = { findByHash: () => Promise.reject(new Error('db down')) };
    await expect(authenticateApiKey(generateApiKey(), failing)).rejects.toThrow('db down');
  });

  it('missing, unknown and revoked keys are indistinguishable to the caller', async () => {
    const store = new FakeKeyStore();
    const revoked = store.add('finance', { revoked: true });
    const results = await Promise.all([
      authenticateApiKey(undefined, store),
      authenticateApiKey(generateApiKey(), store),
      authenticateApiKey(revoked, store),
    ]);
    expect(results).toEqual([null, null, null]);
  });
});
