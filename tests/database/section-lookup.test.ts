import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOCUMENT_TEAMS, TEAMS, type DocumentTeam, type Team } from '../../src/auth/index.js';
import { GENERIC_NOT_FOUND_MESSAGE, lookupSection } from '../../src/retrieval/index.js';
import { contextFor } from '../helpers/fixtures.js';
import {
  hasTestDatabase,
  insertDocument,
  openTestDatabase,
  resetTestDatabase,
} from '../helpers/test-db.js';

const DOC_FOR_TAG: Record<DocumentTeam, string> = {
  hr: 'hr-salary-bands',
  finance: 'finance-expense-policy',
  all: 'all-it-security-handbook',
};
const SECTION = 'band-structure';
const SECRET_TEXT = 'RESTRICTED-CONTENT-MARKER';

const ALLOWED: Record<Team, Record<DocumentTeam, boolean>> = {
  hr: { hr: true, finance: false, all: true },
  finance: { hr: false, finance: true, all: true },
  general: { hr: false, finance: false, all: true },
};

describe.skipIf(!hasTestDatabase)('section lookup: access control and generic not-found', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = await openTestDatabase();
    await resetTestDatabase(pool);
    for (const tag of DOCUMENT_TEAMS) {
      await insertDocument(pool, {
        docId: DOC_FOR_TAG[tag],
        team: tag,
        sections: [
          { sectionId: SECTION, heading: 'Band Structure', content: `${SECRET_TEXT} ${tag}` },
        ],
      });
    }
    // Superseded v1 and current v2 share a doc_id; only v2 may be returned.
    await insertDocument(pool, {
      docId: 'hr-leave-policy',
      team: 'hr',
      version: '1.0',
      isCurrent: false,
      sections: [{ sectionId: 'annual-leave', heading: 'Annual Leave', content: '20 days' }],
    });
    await insertDocument(pool, {
      docId: 'hr-leave-policy',
      team: 'hr',
      version: '2.0',
      sections: [{ sectionId: 'annual-leave', heading: 'Annual Leave', content: '24 days' }],
    });
  });
  afterAll(async () => {
    await resetTestDatabase(pool);
    await pool.end();
  });

  for (const team of TEAMS) {
    for (const tag of DOCUMENT_TEAMS) {
      const allowed = ALLOWED[team][tag];
      it(`${team} ${allowed ? 'can read' : 'gets generic not-found for'} a ${tag} document`, async () => {
        const result = await lookupSection(pool, contextFor(team), DOC_FOR_TAG[tag], SECTION);
        if (allowed) {
          expect(result.status).toBe('found');
          if (result.status === 'found') expect(result.section.content).toContain(tag);
        } else {
          expect(result).toEqual({ status: 'not_found', message: GENERIC_NOT_FOUND_MESSAGE });
        }
      });
    }
  }

  it('restricted, nonexistent-document and nonexistent-section lookups are identical', async () => {
    const finance = contextFor('finance');
    const restricted = await lookupSection(pool, finance, 'hr-salary-bands', SECTION);
    const missingDoc = await lookupSection(pool, finance, 'made-up-document-id', SECTION);
    const missingSection = await lookupSection(pool, finance, 'all-it-security-handbook', 'nope');
    const malformed = await lookupSection(pool, finance, { $ne: null }, 42);

    expect(missingDoc).toEqual(restricted);
    expect(missingSection).toEqual(restricted);
    expect(malformed).toEqual(restricted);
    // Same serialised bytes, so the status/body an API layer builds from it is identical too.
    const serialised = new Set(
      [restricted, missingDoc, missingSection, malformed].map((r) => JSON.stringify(r)),
    );
    expect(serialised.size).toBe(1);
  });

  it('the not-found reply contains no hint of the restricted document', async () => {
    const result = await lookupSection(pool, contextFor('finance'), 'hr-salary-bands', SECTION);
    const text = JSON.stringify(result).toLowerCase();
    for (const leak of [
      'salary',
      'hr-',
      'band',
      'restricted',
      'access',
      'permission',
      'forbidden',
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it('returns only the current version of a document that has several versions', async () => {
    const result = await lookupSection(pool, contextFor('hr'), 'hr-leave-policy', 'annual-leave');
    expect(result.status).toBe('found');
    if (result.status === 'found') {
      expect(result.section.content).toBe('24 days');
      expect(result.section.version).toBe('2.0');
    }
  });

  it('restricted and nonexistent lookups take similar time', async () => {
    const finance = contextFor('finance');
    const rounds = 150;
    const restricted: number[] = [];
    const missing: number[] = [];
    const time = async (docId: string): Promise<number> => {
      const start = process.hrtime.bigint();
      await lookupSection(pool, finance, docId, SECTION);
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    for (let i = 0; i < 20; i++) await time('hr-salary-bands'); // warm up
    for (let i = 0; i < rounds; i++) {
      // Interleave so drift affects both equally.
      restricted.push(await time('hr-salary-bands'));
      missing.push(await time('made-up-document-id'));
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
    const [r, m] = [median(restricted), median(missing)];
    // Same statement and plan: medians should agree to well within a millisecond of noise.
    expect(Math.abs(r - m)).toBeLessThan(Math.max(1, 0.5 * Math.max(r, m)));
  });
});
