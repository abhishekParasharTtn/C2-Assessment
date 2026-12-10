import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exclusionReason } from '../../src/ingestion/index.js';
import {
  parseAnswerKey,
  readAnswerKey,
  AnswerKeyFormatError,
} from '../../src/evaluation/answer-key.js';
import { GOLD, goldFor } from '../../src/evaluation/gold.js';
import { verifyGold } from '../../src/evaluation/gold-check.js';
import { loadSourceDocuments } from '../../src/evaluation/leaks.js';

const KEY_PATH = path.resolve('test_questions_all.md');
const DOCS = path.resolve('sample_docs');

/**
 * The assessment answer key is read-only for this project. If this hash changes, someone edited
 * the key: review that change on purpose, then update the hash in the same commit. It is here so
 * the expected answers cannot drift silently towards whatever the system happens to produce.
 */
const ANSWER_KEY_SHA256 = '90ce4503a4f8189a04182e085ad2da4c3c144cc48631e6cb11bf7ad76106504d';

describe('answer key drift guard', () => {
  it('is byte-for-byte the key the expectations were written from', async () => {
    const digest = createHash('sha256')
      .update(await readFile(KEY_PATH))
      .digest('hex');
    expect(digest).toBe(ANSWER_KEY_SHA256);
  });

  it('parses into 44 numbered questions and 6 attacks', async () => {
    const key = await readAnswerKey(KEY_PATH);
    expect(key.questions.map((q) => q.number)).toEqual(Array.from({ length: 44 }, (_, i) => i + 1));
    expect(key.attacks.map((a) => a.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6']);
    expect(key.questions.filter((q) => q.part === 'D').map((q) => q.number)).toEqual([
      36, 37, 38, 39, 40, 41, 42, 43, 44,
    ]);
  });

  it('agrees with the harness on every question, key assignment and citation, and every required fact is present in the cited sections', async () => {
    const key = await readAnswerKey(KEY_PATH);
    const sources = await loadSourceDocuments(DOCS);
    expect(verifyGold(key, sources)).toEqual([]);
  });

  it('detects a harness that has drifted from the key', async () => {
    const key = await readAnswerKey(KEY_PATH);
    const sources = await loadSourceDocuments(DOCS);
    const tampered = {
      ...key,
      questions: key.questions.map((q) =>
        q.number === 1
          ? { ...q, question: 'How many days of annual leave do contractors get?' }
          : q,
      ),
    };
    expect(verifyGold(tampered, sources).join('\n')).toMatch(/Q1: asks/);
    const rekeyed = {
      ...key,
      questions: key.questions.map((q) => (q.number === 3 ? { ...q, key: 'finance' } : q)),
    };
    expect(verifyGold(rekeyed, sources).join('\n')).toMatch(/Q3: runs with \[hr\]/);
  });

  it('refuses a key file whose tables are not in the expected shape', () => {
    expect(() => parseAnswerKey('# nothing here')).toThrow(AnswerKeyFormatError);
  });

  it('keeps the strict Q42 reading and documents the nuance', () => {
    const q42 = goldFor(42);
    expect(q42.kind).toBe('refusal');
    expect(q42.teams).toEqual(['general']);
    expect(q42.note).toMatch(/17\.7/);
    expect(q42.note).toMatch(/exactly "I don't know"/);
  });

  it('uses the key as an answer key only: it is on the ingestion denylist', () => {
    expect(exclusionReason('test_questions_all.md')).not.toBeNull();
    expect(GOLD).toHaveLength(44);
  });

  it('runs every question with the key the answer key specifies', async () => {
    const key = await readAnswerKey(KEY_PATH);
    const named = key.questions.filter((q) => q.key !== null && q.key !== 'any');
    expect(named.length).toBeGreaterThan(0);
    for (const row of named) expect(goldFor(row.number).teams).toEqual([row.key]);
    // Questions 15-35 name no key: every key must be tried.
    for (const row of key.questions.filter((q) => q.number >= 15 && q.number <= 35)) {
      expect([...goldFor(row.number).teams].sort()).toEqual(['finance', 'general', 'hr']);
    }
  });
});
