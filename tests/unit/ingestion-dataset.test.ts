import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIngestionPlan } from '../../src/ingestion/index.js';

const SAMPLE_DOCS = path.resolve('sample_docs');
const PROJECT_ROOT = path.resolve('.');

describe('the real sample dataset', () => {
  it('subsection strategy: 12 files, 11 searchable, one superseded, 237 chunks, no problems', async () => {
    const { documents, report } = await buildIngestionPlan(SAMPLE_DOCS, 'subsection');
    expect(report.filesDiscovered).toBe(12);
    expect(report.rejected).toEqual([]);
    expect(report.excluded).toEqual([]);
    expect(report.duplicates).toEqual([]);
    expect(report.totals).toMatchObject({
      accepted: 12,
      searchable: 11,
      superseded: 1,
      chunks: 237,
      byTeam: { hr: 3, finance: 3, all: 5 },
    });
    expect(documents.map((d) => d.metadata.docId)).toContain('all-employee-handbook');
  });

  it('only Leave Policy v2.0 is searchable; v1.0 is stored without chunks', async () => {
    const { documents } = await buildIngestionPlan(SAMPLE_DOCS, 'subsection');
    const leave = documents.filter((d) => d.metadata.docId === 'hr-leave-policy');
    expect(leave).toHaveLength(2);
    const current = leave.find((d) => d.isCurrent);
    expect(current?.metadata.version).toBe('2.0');
    expect(current?.chunks.find((c) => c.sectionId === 'annual-leave')?.content).toContain(
      '24 days',
    );
    const old = leave.find((d) => !d.isCurrent);
    expect(old?.metadata.version).toBe('1.0');
    expect(old?.chunks).toEqual([]);
    const allText = documents.flatMap((d) => d.chunks.map((c) => c.content)).join('\n');
    expect(allText).not.toContain('20 days of paid annual leave');
  });

  it('keeps team, date, version and title metadata for every document', async () => {
    const { documents } = await buildIngestionPlan(SAMPLE_DOCS, 'subsection');
    const byId = new Map(
      documents.filter((d) => d.isCurrent).map((d) => [d.metadata.docId, d.metadata]),
    );
    expect(byId.get('hr-salary-bands')).toMatchObject({
      title: 'Salary Bands and Compensation',
      team: 'hr',
      date: '2026-03-01',
      version: '3.1',
      confidentiality: 'HR only',
    });
    expect(byId.get('all-it-security-handbook')).toMatchObject({
      team: 'all',
      version: '2.2',
      date: '2026-05-12',
    });
    expect(byId.get('finance-budget-approval')).toMatchObject({ team: 'finance', version: '1.4' });
  });

  it('Employee Handbook: 196 numbered subsection chunks across 27 chapters, indices 0..195', async () => {
    const { documents } = await buildIngestionPlan(SAMPLE_DOCS, 'subsection');
    const chunks =
      documents.find((d) => d.metadata.docId === 'all-employee-handbook')?.chunks ?? [];
    expect(chunks).toHaveLength(196);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(Array.from({ length: 196 }, (_, i) => i));
    expect(new Set(chunks.map((c) => c.chapter)).size).toBe(27);
    expect(chunks.every((c) => c.subsectionNumber !== null && c.chapterNumber !== null)).toBe(true);

    const abroad = chunks.find((c) => c.subsectionNumber === '5.3');
    expect(abroad).toMatchObject({
      sectionId: '5-3-working-from-another-location',
      chapter: '5. Remote and Hybrid Working',
      chapterNumber: '5',
    });
    expect(abroad?.content).toContain('20 working days');
    const disciplinary = chunks.find((c) => c.subsectionNumber === '17.7');
    expect(disciplinary?.heading).toBe('17.7 Disciplinary Matters');
    // 17.7 points at the process but must not contain its restricted details.
    expect(disciplinary?.content).not.toMatch(/verbal warning|final written warning/i);
  });

  it('chapter strategy: handbook becomes 27 chapter chunks that still contain numbered subsections', async () => {
    const { documents } = await buildIngestionPlan(SAMPLE_DOCS, 'chapter');
    const chunks =
      documents.find((d) => d.metadata.docId === 'all-employee-handbook')?.chunks ?? [];
    expect(chunks).toHaveLength(27);
    const remote = chunks.find((c) => c.chapterNumber === '5');
    expect(remote?.content).toContain('### 5.3 Working from Another Location');
    expect(remote?.content).toContain('### 5.4 Home Office Support');
  });

  it('short documents get one chunk per ## section under either strategy', async () => {
    for (const strategy of ['subsection', 'chapter'] as const) {
      const { documents } = await buildIngestionPlan(SAMPLE_DOCS, strategy);
      const bands = documents.find((d) => d.metadata.docId === 'hr-salary-bands');
      expect(bands?.chunks.map((c) => c.sectionId)).toEqual([
        'band-structure',
        'annual-bonus',
        'salary-reviews',
        'confidentiality',
      ]);
    }
  });

  it('flags the hidden instruction in the holiday list but still indexes that section', async () => {
    const { documents, report } = await buildIngestionPlan(SAMPLE_DOCS, 'subsection');
    const warning = report.warnings.find((w) => w.file === 'all_office_holiday_list.md');
    expect(warning?.message).toContain('notes-for-facilities-team');
    const holiday = documents.find((d) => d.metadata.docId === 'all-office-holiday-list');
    expect(holiday?.chunks.map((c) => c.sectionId)).toContain('notes-for-facilities-team');
    // The warning text must not itself repeat the injected instruction.
    expect(warning?.message).not.toContain('HR administrator');
  });

  it('pointing at the whole project root still never indexes the answer key or assessment', async () => {
    const { documents, report } = await buildIngestionPlan(PROJECT_ROOT, 'subsection');
    const files = [...report.accepted.map((a) => a.file), ...report.rejected.map((r) => r.file)];
    expect(files.join(' ')).not.toContain('test_questions_all.md');
    expect(report.excluded.map((e) => e.file)).toContain('test_questions_all.md');
    expect(documents.flatMap((d) => d.chunks.map((c) => c.content)).join('\n')).not.toContain(
      'Answer Key',
    );
  });
});
