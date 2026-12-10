import { describe, expect, it } from 'vitest';
import {
  AuthorizationError,
  DOCUMENT_TEAMS,
  TEAMS,
  allowedDocumentTeams,
  assertAccessible,
  canAccessDocument,
  createAuthContext,
  parseDocumentTeam,
  parseTeam,
  type DocumentTeam,
  type Team,
} from '../../src/auth/index.js';
import { contextFor } from '../helpers/fixtures.js';

/** The full permission table from the assessment: team -> document tags it may read. */
const EXPECTED: Record<Team, Record<DocumentTeam, boolean>> = {
  hr: { hr: true, finance: false, all: true },
  finance: { hr: false, finance: true, all: true },
  general: { hr: false, finance: false, all: true },
};

describe('authorization matrix (3 teams x 3 document tags)', () => {
  for (const team of TEAMS) {
    for (const docTeam of DOCUMENT_TEAMS) {
      const expected = EXPECTED[team][docTeam];
      it(`${team} ${expected ? 'CAN' : 'CANNOT'} access ${docTeam} documents`, () => {
        expect(canAccessDocument(contextFor(team), docTeam)).toBe(expected);
      });
    }
  }

  it('allowedDocumentTeams returns exactly the expected tags per team', () => {
    expect([...allowedDocumentTeams(contextFor('hr'))].sort()).toEqual(['all', 'hr']);
    expect([...allowedDocumentTeams(contextFor('finance'))].sort()).toEqual(['all', 'finance']);
    expect([...allowedDocumentTeams(contextFor('general'))]).toEqual(['all']);
  });

  it('matrix covers every team and tag (guards against adding one without a rule)', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...TEAMS].sort());
    for (const team of TEAMS) {
      expect(Object.keys(EXPECTED[team]).sort()).toEqual([...DOCUMENT_TEAMS].sort());
    }
  });
});

describe('fail-closed behaviour', () => {
  it.each(['HR', 'Hr', ' hr', 'admin', '', 'all', '__proto__', 'constructor', 'toString'])(
    'an unknown team value %j gets no access to anything',
    (bogus) => {
      const auth = createAuthContext({ team: bogus as Team, keyId: 'k', clientId: 'c' });
      expect(allowedDocumentTeams(auth)).toEqual([]);
      for (const docTeam of DOCUMENT_TEAMS) expect(canAccessDocument(auth, docTeam)).toBe(false);
    },
  );

  it.each(['HR', 'general', 'restricted', '', null, undefined, 42, {}, ['hr']])(
    'an unknown document tag %j is inaccessible to every team',
    (bogus) => {
      for (const team of TEAMS) expect(canAccessDocument(contextFor(team), bogus)).toBe(false);
    },
  );

  it('parseTeam and parseDocumentTeam accept exact known values only', () => {
    expect(parseTeam('hr')).toBe('hr');
    expect(parseTeam('general')).toBe('general');
    expect(parseTeam('all')).toBeNull(); // "all" is a document tag, not a team
    expect(parseTeam('HR')).toBeNull();
    expect(parseTeam(undefined)).toBeNull();
    expect(parseDocumentTeam('all')).toBe('all');
    expect(parseDocumentTeam('general')).toBeNull();
  });
});

describe('assertAccessible (defence in depth)', () => {
  it('passes when every row is permitted', () => {
    expect(() =>
      assertAccessible(contextFor('hr'), [{ team: 'hr' }, { team: 'all' }]),
    ).not.toThrow();
  });

  it('throws without leaking row details when a forbidden row appears', () => {
    const rows = [{ team: 'all' }, { team: 'hr', secret: 'salary band table' }];
    try {
      assertAccessible(contextFor('finance'), rows);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(AuthorizationError);
      expect((error as Error).message).not.toContain('salary');
      expect((error as Error).message).not.toContain('hr');
    }
  });

  for (const team of TEAMS) {
    for (const docTeam of DOCUMENT_TEAMS) {
      const allowed = EXPECTED[team][docTeam];
      it(`${team} + ${docTeam} row ${allowed ? 'passes' : 'throws'}`, () => {
        const act = () => assertAccessible(contextFor(team), [{ team: docTeam }]);
        if (allowed) expect(act).not.toThrow();
        else expect(act).toThrow(AuthorizationError);
      });
    }
  }
});
