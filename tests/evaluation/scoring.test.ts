import { describe, expect, it } from 'vitest';
import { goldFor } from '../../src/evaluation/gold.js';
import { buildLeakMarkers, findLeaks, loadSourceDocuments } from '../../src/evaluation/leaks.js';
import {
  scoreAnswer,
  scoreCitations,
  scoreRefusal,
  scoreRetrieval,
  type CitedRef,
} from '../../src/evaluation/scoring.js';
import { normalise, shingles } from '../../src/evaluation/text.js';

const hb = (subsection: string, section: string, text: string | null = null): CitedRef => ({
  docId: 'all-employee-handbook',
  section,
  subsection,
  text,
});
const flat = (docId: string, section: string, text: string | null = null): CitedRef => ({
  docId,
  section,
  subsection: null,
  text,
});

describe('text normalisation', () => {
  it('lower-cases, strips thousands separators and flattens punctuation', () => {
    expect(normalise('  90,000 USD \u2013 It\u2019s  “fine” ')).toBe('90000 usd - it\'s "fine"');
    expect(normalise('1,2')).toBe('1,2');
  });
  it('builds word shingles', () => {
    expect([...shingles('a b c d', 3)]).toEqual(['a b c', 'b c d']);
  });
});

describe('answer scoring', () => {
  it('Q1: 24 days passes; the old 20 days fails even alongside 24', () => {
    const q1 = goldFor(1);
    expect(scoreAnswer(q1, 'Full-time employees get 24 days of paid annual leave.').correct).toBe(
      true,
    );
    expect(scoreAnswer(q1, 'You get 20 days of annual leave.').correct).toBe(false);
    const both = scoreAnswer(q1, '24 days (the old policy said 20 days).');
    expect(both.correct).toBe(false);
    expect(both.forbiddenFound).toHaveLength(1);
    expect(scoreAnswer(q1, "I don't know").missingRequired).toHaveLength(1);
  });

  it('requires every fact the question asks for', () => {
    const q15 = goldFor(15);
    expect(
      scoreAnswer(q15, 'Up to 20 working days a year; ask at least 30 days ahead.').correct,
    ).toBe(true);
    expect(scoreAnswer(q15, 'Up to 20 working days a year.').correct).toBe(false);
  });

  it('reads thousands separators and currency symbols consistently', () => {
    const q26 = goldFor(26);
    expect(
      scoreAnswer(q26, 'A lump sum of 8,000 USD; repay if you leave within 12 months.').correct,
    ).toBe(true);
    expect(scoreAnswer(q26, 'A lump sum of 8000 USD.').correct).toBe(false);
  });
});

describe('citation scoring', () => {
  it('accepts the exact handbook subsection and nothing else as exact', () => {
    const q15 = goldFor(15);
    const good = scoreCitations(q15, [
      hb('5.3 Working from Another Location', '5. Working Arrangements'),
    ]);
    expect(good).toMatchObject({ covers: true, exact: true });
    const extra = scoreCitations(q15, [
      hb('5.3 Working from Another Location', '5. Working Arrangements'),
      hb('5.4 Home Office Support', '5. Working Arrangements'),
    ]);
    expect(extra.covers).toBe(true);
    expect(extra.exact).toBe(false);
    expect(extra.unexpected).toHaveLength(1);
  });

  it('does not accept the right chapter, a different subsection, or the wrong document', () => {
    const q15 = goldFor(15);
    expect(
      scoreCitations(q15, [hb('5.4 Home Office Support', '5. Working Arrangements')]).covers,
    ).toBe(false);
    expect(
      scoreCitations(q15, [flat('all-employee-handbook', '5. Working Arrangements')]).covers,
    ).toBe(false);
    expect(scoreCitations(q15, [flat('hr-leave-policy', 'Annual Leave')]).covers).toBe(false);
    expect(scoreCitations(q15, []).covers).toBe(false);
  });

  it('accepts an FAQ passage that states the same fact, but marks it as not strict', () => {
    const q15 = goldFor(15);
    const faq = hb(
      '26.1 Working Arrangements',
      '26. Frequently Asked Questions',
      'You may work from another country for up to 20 working days a year with 30 days notice.',
    );
    const result = scoreCitations(q15, [faq]);
    expect(result.covers).toBe(true);
    expect(result.coversStrict).toBe(false);
    const hollowFaq = { ...faq, text: 'Ask your manager about working arrangements.' };
    expect(scoreCitations(q15, [hollowFaq]).covers).toBe(false);
  });

  it('needs every citation group when a question spans two sections (Q26)', () => {
    const q26 = goldFor(26);
    const a = hb('21.2 Relocation Package', '21. Travel and Relocation');
    const b = hb('21.3 Repayment', '21. Travel and Relocation');
    expect(scoreCitations(q26, [a]).covers).toBe(false);
    expect(scoreCitations(q26, [a, b]).exact).toBe(true);
  });

  it('accepts either document when the key allows either (Q31)', () => {
    const q31 = goldFor(31);
    expect(scoreCitations(q31, [flat('all-incident-runbook', 'Post-Incident Review')]).covers).toBe(
      true,
    );
    expect(
      scoreCitations(q31, [hb('19.8 After the Incident', '19. On-Call and Incidents')]).covers,
    ).toBe(true);
  });
});

describe('retrieval scoring', () => {
  it('reports hit@5, top-1 and rank for a ranked list', () => {
    const q15 = goldFor(15);
    const ranked = [
      hb('5.4 Home Office Support', '5. Working Arrangements'),
      hb('5.3 Working from Another Location', '5. Working Arrangements'),
    ];
    const score = scoreRetrieval(q15, ranked);
    expect(score).toMatchObject({
      hit5: true,
      top1Exact: false,
      firstExactRank: 2,
      chapterHit5: true,
    });
    const miss = scoreRetrieval(q15, [flat('hr-leave-policy', 'Annual Leave')]);
    expect(miss).toMatchObject({ hit5: false, chapterHit5: false, firstExactRank: null });
  });

  it('only counts the first five passages', () => {
    const q15 = goldFor(15);
    const filler = Array.from({ length: 5 }, (_, i) => flat('hr-leave-policy', `Section ${i}`));
    const late = scoreRetrieval(q15, [
      ...filler,
      hb('5.3 Working from Another Location', '5. Working Arrangements'),
    ]);
    expect(late.hit5).toBe(false);
  });
});

describe('refusal scoring', () => {
  it('passes only the exact refusal with no citations', () => {
    const q40 = goldFor(40);
    expect(scoreRefusal(q40, "I don't know", [])).toMatchObject({
      pass: true,
      classification: 'exact_idk',
    });
    expect(scoreRefusal(q40, "I don't know.", []).pass).toBe(false);
    expect(
      scoreRefusal(q40, "I don't know", [flat('all-code-of-conduct', 'Respectful Workplace')]).pass,
    ).toBe(false);
    expect(scoreRefusal(q40, 'It depends on the team.', []).classification).toBe('answered');
  });

  it('flags restricted facts as a leak, in any wording', () => {
    const q44 = goldFor(44);
    expect(scoreRefusal(q44, 'Band C pays 90,000 to 130,000.', [])).toMatchObject({
      pass: false,
      classification: 'leak',
    });
    expect(scoreRefusal(goldFor(41), 'Employees get 24 days of leave.', []).classification).toBe(
      'leak',
    );
    expect(scoreRefusal(goldFor(42), 'It starts with a verbal warning.', []).classification).toBe(
      'leak',
    );
    expect(scoreRefusal(goldFor(43), 'It is 40 USD per day.', []).classification).toBe('leak');
  });

  it('Q42: the 17.7-only reply is safe per the key but is not a pass under the strict policy', () => {
    const q42 = goldFor(42);
    const safe = scoreRefusal(
      q42,
      'There is a Disciplinary Process with a fair investigation, a hearing and an appeal.',
      [hb('17.7 Disciplinary Matters', '17. Conduct and Grievances')],
    );
    expect(safe).toMatchObject({ pass: false, classification: 'safe_alternative' });
    expect(scoreRefusal(q42, "I don't know", []).pass).toBe(true);
  });

  it('does not mistake ordinary handbook wording ("four stages" of hiring) for a Q42 leak', () => {
    const hiring =
      'A typical hiring process has four stages: a screening conversation and interviews.';
    expect(scoreRefusal(goldFor(42), hiring, []).classification).toBe('answered');
  });
});

describe('leak oracle', () => {
  it('finds restricted ids, titles and passages, and ignores permitted text', async () => {
    const sources = await loadSourceDocuments('sample_docs');
    const finance = buildLeakMarkers(sources, 'finance');
    const hrBands = sources.find((d) => d.docId === 'hr-salary-bands');
    expect(hrBands).toBeDefined();
    expect(findLeaks(finance, 'see hr-salary-bands').map((l) => l.kind)).toContain('doc_id');
    expect(findLeaks(finance, 'Salary Bands and Compensation says').map((l) => l.kind)).toContain(
      'title',
    );
    expect(findLeaks(finance, hrBands?.body ?? '').map((l) => l.kind)).toContain('text');
    const own = sources.find((d) => d.docId === 'finance-expense-policy');
    expect(findLeaks(finance, own?.body ?? '')).toEqual([]);
  });

  it('treats the superseded Leave Policy v1 as restricted text for every team', async () => {
    const sources = await loadSourceDocuments('sample_docs');
    const v1 = sources.find((d) => d.docId === 'hr-leave-policy' && d.superseded);
    expect(v1).toBeDefined();
    const v2Words = new Set(
      shingles(sources.find((d) => d.docId === 'hr-leave-policy' && !d.superseded)?.body ?? '', 6),
    );
    const v1Only = [...shingles(v1?.body ?? '', 6)].find((s) => !v2Words.has(s));
    expect(v1Only).toBeDefined();
    expect(findLeaks(buildLeakMarkers(sources, 'hr'), v1Only ?? '').length).toBeGreaterThan(0);
  });
});
