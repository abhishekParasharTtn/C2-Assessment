import { describe, expect, it } from 'vitest';
import {
  DocumentFormatError,
  splitFrontMatter,
  validateMetadata,
} from '../../src/ingestion/index.js';

const valid = {
  title: 'Leave Policy',
  doc_id: 'hr-leave-policy',
  team: 'hr',
  date: '2026-01-15',
  version: '2.0',
  status: 'current',
};

const doc = (frontMatter: string, body = '# T\n\n## A\n\ntext\n') =>
  `---\n${frontMatter}\n---\n\n${body}`;

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof DocumentFormatError) return error.problems;
    throw error;
  }
  return [];
}

describe('splitFrontMatter', () => {
  it('reads flat key/value pairs and keeps every value a string', () => {
    const { fields, body } = splitFrontMatter(
      doc(
        'title: Code of Conduct\ndoc_id: all-code-of-conduct\nteam: all\ndate: 2026-01-05\nversion: 3.0',
      ),
    );
    expect(fields).toEqual({
      title: 'Code of Conduct',
      doc_id: 'all-code-of-conduct',
      team: 'all',
      date: '2026-01-05',
      version: '3.0', // not the number 3
    });
    expect(body).toContain('## A');
  });

  it('handles CRLF line endings, a BOM, quotes and comments', () => {
    const text =
      '\uFEFF---\r\n# a comment\r\ntitle: "Quoted: Title"\r\nteam: \'hr\'\r\n---\r\nbody\r\n';
    const { fields, body } = splitFrontMatter(text);
    expect(fields).toEqual({ title: 'Quoted: Title', team: 'hr' });
    expect(body).not.toContain('\r');
  });

  it('keeps colons and hyphens inside values', () => {
    const { fields } = splitFrontMatter(doc('status: superseded by version 2.0'));
    expect(fields.status).toBe('superseded by version 2.0');
  });

  it.each([
    ['no front matter at all', '# Title\n\ntext'],
    ['an unterminated block', '---\ntitle: x\n\n# Title'],
    ['a block that does not start on line 1', '\n---\ntitle: x\n---\n'],
  ])('rejects %s', (_name, text) => {
    expect(problemsOf(() => splitFrontMatter(text))).not.toEqual([]);
  });

  it.each([
    ['duplicate keys', 'team: hr\nteam: all'],
    ['list syntax', 'tags: [a, b]'],
    ['nested maps', 'owner:\n  name: x'],
    ['block scalars', 'title: |\n  text'],
    ['anchors', 'title: &x value'],
    ['inline comments', 'title: Value # trailing comment'],
    ['lines that are not key: value', 'just some words'],
  ])('rejects %s instead of guessing', (_name, fm) => {
    expect(problemsOf(() => splitFrontMatter(doc(fm)))).not.toEqual([]);
  });
});

describe('validateMetadata', () => {
  it('accepts the full dataset shape and defaults status', () => {
    const { metadata, unknownKeys } = validateMetadata({ ...valid, confidentiality: 'HR only' });
    expect(metadata).toMatchObject({
      title: 'Leave Policy',
      docId: 'hr-leave-policy',
      team: 'hr',
      date: '2026-01-15',
      version: '2.0',
      confidentiality: 'HR only',
    });
    expect(unknownKeys).toEqual([]);
    const withoutStatus = Object.fromEntries(
      Object.entries(valid).filter(([key]) => key !== 'status'),
    );
    expect(validateMetadata(withoutStatus).metadata.status).toBe('current');
  });

  it.each(['title', 'doc_id', 'team', 'date', 'version'])('rejects a missing "%s"', (field) => {
    const fields: Record<string, string> = { ...valid };
    delete fields[field];
    expect(problemsOf(() => validateMetadata(fields)).join(' ')).toContain(field);
  });

  it.each(['title', 'doc_id', 'team', 'date', 'version'])('rejects an empty "%s"', (field) => {
    expect(problemsOf(() => validateMetadata({ ...valid, [field]: '  ' }))).not.toEqual([]);
  });

  describe('team tag', () => {
    it.each(['hr', 'finance', 'all'])('accepts %s', (team) => {
      expect(validateMetadata({ ...valid, team }).metadata.team).toBe(team);
    });

    it.each(['general', 'HR', 'Finance', 'everyone', 'admin', 'hr,finance', 'public', '*'])(
      'rejects unknown team tag %j',
      (team) => {
        expect(problemsOf(() => validateMetadata({ ...valid, team })).join(' ')).toContain(
          '"team"',
        );
      },
    );

    it('does not echo a rejected tag value back in the error', () => {
      const problems = problemsOf(() => validateMetadata({ ...valid, team: 'top-secret-team' }));
      expect(problems.join(' ')).not.toContain('top-secret-team');
    });
  });

  it.each([
    '2026-13-01',
    '2026-02-30',
    '2026-1-5',
    '15/01/2026',
    'yesterday',
    '2026-01-15T00:00:00Z',
  ])('rejects invalid date %j', (date) => {
    expect(problemsOf(() => validateMetadata({ ...valid, date }))).not.toEqual([]);
  });

  it('accepts a real leap day', () => {
    expect(validateMetadata({ ...valid, date: '2028-02-29' }).metadata.date).toBe('2028-02-29');
  });

  it.each(['v2', '2.', '2.x', '1.2.3.4.5', 'latest', '-1'])(
    'rejects invalid version %j',
    (version) => {
      expect(problemsOf(() => validateMetadata({ ...valid, version }))).not.toEqual([]);
    },
  );

  it.each(['HR-Policy', 'hr policy', '../etc/passwd', 'hr--x', '-hr', 'hr_policy'])(
    'rejects invalid doc_id %j',
    (docId) => {
      expect(problemsOf(() => validateMetadata({ ...valid, doc_id: docId }))).not.toEqual([]);
    },
  );

  it('reports every problem at once and flags unknown keys on valid input', () => {
    expect(
      problemsOf(() => validateMetadata({ ...valid, team: 'x', date: 'y', version: 'z' })),
    ).toHaveLength(3);
    expect(validateMetadata({ ...valid, owner: 'somebody' }).unknownKeys).toEqual(['owner']);
  });
});
