import { describe, expect, it } from 'vitest';
import {
  DocumentFormatError,
  chunkDocument,
  headingNumber,
  slugify,
} from '../../src/ingestion/index.js';

const FLAT = `# Salary Bands and Compensation

## Band Structure

Annual base salary ranges.

| Band | Range |
| --- | --- |
| C | 90,000 to 130,000 |

## Annual Bonus

Bonus target is 10%.
`;

const NESTED = `# Employee Handbook

## 5. Remote and Hybrid Working

### 5.1 Our Hybrid Model

Three days in the office.

### 5.3 Working from Another Location

Up to 20 working days per year.

## 6. Performance Management

### 6.6 Performance Improvement Plans

A PIP lasts 60 days.

## 25. Glossary

Short glossary with no subsections.
`;

function problemsOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof DocumentFormatError) return error.problems.join(' | ');
    throw error;
  }
  return '';
}

describe('slugify and headingNumber', () => {
  it('builds stable section ids', () => {
    expect(slugify('Band Structure')).toBe('band-structure');
    expect(slugify('5.3 Working from Another Location')).toBe('5-3-working-from-another-location');
    expect(slugify('  Passwords & Access!  ')).toBe('passwords-access');
    expect(slugify('Café Menu')).toBe('cafe-menu');
  });

  it('extracts numbering from headings', () => {
    expect(headingNumber('5.3 Working from Another Location')).toBe('5.3');
    expect(headingNumber('5. Remote and Hybrid Working')).toBe('5');
    expect(headingNumber('19.10 Something')).toBe('19.10');
    expect(headingNumber('Band Structure')).toBeNull();
    expect(headingNumber('2026 Plans')).toBe('2026');
  });
});

describe('flat documents (## sections)', () => {
  for (const strategy of ['subsection', 'chapter'] as const) {
    it(`${strategy}: one chunk per ## section, with tables kept intact`, () => {
      const { chunks } = chunkDocument(FLAT, strategy, 'Salary Bands');
      expect(chunks.map((c) => c.sectionId)).toEqual(['band-structure', 'annual-bonus']);
      expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1]);
      expect(chunks[0]?.content).toContain('| C | 90,000 to 130,000 |');
      expect(chunks[0]).toMatchObject({
        heading: 'Band Structure',
        chapter: 'Band Structure',
        subsection: null,
        chapterNumber: null,
        subsectionNumber: null,
      });
      expect(chunks[0]?.content).not.toContain('## Band Structure');
    });
  }
});

describe('nested documents (Employee Handbook shape)', () => {
  it('subsection strategy: one chunk per ### with chapter context and numbers preserved', () => {
    const { chunks } = chunkDocument(NESTED, 'subsection', 'Handbook');
    expect(chunks.map((c) => c.heading)).toEqual([
      '5.1 Our Hybrid Model',
      '5.3 Working from Another Location',
      '6.6 Performance Improvement Plans',
      '25. Glossary', // a chapter without ### stays one chunk
    ]);
    const abroad = chunks[1];
    expect(abroad).toMatchObject({
      chunkIndex: 1,
      sectionId: '5-3-working-from-another-location',
      chapter: '5. Remote and Hybrid Working',
      chapterNumber: '5',
      subsection: '5.3 Working from Another Location',
      subsectionNumber: '5.3',
      content: 'Up to 20 working days per year.',
    });
    expect(chunks[3]).toMatchObject({ subsection: null, chapterNumber: '25' });
  });

  it('chapter strategy: one chunk per ## chapter containing its numbered ### subsections', () => {
    const { chunks } = chunkDocument(NESTED, 'chapter', 'Handbook');
    expect(chunks.map((c) => c.sectionId)).toEqual([
      '5-remote-and-hybrid-working',
      '6-performance-management',
      '25-glossary',
    ]);
    expect(chunks[0]?.subsection).toBeNull();
    expect(chunks[0]?.content).toContain('### 5.1 Our Hybrid Model');
    expect(chunks[0]?.content).toContain('### 5.3 Working from Another Location');
    expect(chunks[0]?.content).toContain('Up to 20 working days per year.');
    expect(chunks[0]?.content).not.toContain('PIP');
  });

  it('the two strategies cover the same text: every fine chunk lies inside a coarse chunk', () => {
    const fine = chunkDocument(NESTED, 'subsection', 'H').chunks;
    const coarse = chunkDocument(NESTED, 'chapter', 'H').chunks;
    for (const chunk of fine) {
      expect(coarse.some((c) => c.content.includes(chunk.content))).toBe(true);
    }
  });

  it('keeps text between a ## heading and its first ### as its own chunk', () => {
    const md = '## 1. Overview\n\nIntro text.\n\n### 1.1 Detail\n\nDetail text.\n';
    const { chunks } = chunkDocument(md, 'subsection', 'T');
    expect(chunks.map((c) => [c.sectionId, c.content])).toEqual([
      ['1-overview', 'Intro text.'],
      ['1-1-detail', 'Detail text.'],
    ]);
    expect(chunkDocument(md, 'chapter', 'T').chunks[0]?.content).toBe(
      'Intro text.\n\n### 1.1 Detail\n\nDetail text.',
    );
  });
});

describe('markdown edge cases', () => {
  it('ignores headings inside fenced code blocks', () => {
    const md = '## Real\n\n```\n## Not a heading\n### nor this\n```\n\nafter\n';
    const { chunks } = chunkDocument(md, 'subsection', 'T');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain('## Not a heading');
  });

  it('keeps #### and deeper headings inside their section', () => {
    const md = '## A\n\n#### Deep heading\n\ndeep text\n';
    const { chunks } = chunkDocument(md, 'subsection', 'T');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain('#### Deep heading');
  });

  it('keeps text before the first ## instead of dropping it', () => {
    const { chunks } = chunkDocument(
      '# My Doc\n\nPreface text.\n\n## A\n\nbody\n',
      'subsection',
      'T',
    );
    expect(chunks.map((c) => [c.heading, c.content])).toEqual([
      ['My Doc', 'Preface text.'],
      ['A', 'body'],
    ]);
  });

  it('skips empty sections with a warning', () => {
    const { chunks, warnings } = chunkDocument(
      '## A\n\nbody\n\n## Empty\n\n## B\n\nmore\n',
      'subsection',
      'T',
    );
    expect(chunks.map((c) => c.sectionId)).toEqual(['a', 'b']);
    expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1]);
    expect(warnings.join(' ')).toContain('Empty');
  });

  it('strips closing hashes from headings', () => {
    expect(chunkDocument('## Title ##\n\nx\n', 'subsection', 'T').chunks[0]?.heading).toBe('Title');
  });
});

describe('malformed structure is rejected', () => {
  it.each([
    ['a ### before any ##', '# T\n\n### Orphan\n\ntext\n', 'before any'],
    ['two top-level titles', '# One\n\n## A\n\nx\n\n# Two\n\n## B\n\ny\n', 'top-level'],
    ['a document with no content', '# Only a title\n', 'no indexable content'],
    ['an empty body', '', 'no indexable content'],
    ['an unclosed code fence', '## A\n\n```\ncode\n', 'never closed'],
    ['a heading with no text', '##\n\ntext\n', 'no text'],
    ['duplicate section headings', '## Same\n\na\n\n## Same\n\nb\n', 'same section id'],
    [
      'headings that collide after slugging',
      '## Pay & Bonus\n\na\n\n## Pay Bonus\n\nb\n',
      'same section id',
    ],
    ['a heading with no usable characters', '## !!!\n\ntext\n', 'no usable characters'],
  ])('rejects %s', (_name, md, expected) => {
    expect(problemsOf(() => chunkDocument(md, 'subsection', 'T'))).toContain(expected);
  });

  it('same-named subsections under different chapters are fine when numbered', () => {
    const md = '## 1. A\n\n### 1.1 Notes\n\nx\n\n## 2. B\n\n### 2.1 Notes\n\ny\n';
    expect(chunkDocument(md, 'subsection', 'T').chunks.map((c) => c.sectionId)).toEqual([
      '1-1-notes',
      '2-1-notes',
    ]);
  });
});
