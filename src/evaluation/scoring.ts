import { HANDBOOK, type CitationTarget, type GoldQuestion } from './gold.js';
import { matchesAll, normalise } from './text.js';

/** A cited (or retrieved) passage, reduced to what scoring needs. */
export interface CitedRef {
  docId: string;
  /** Chapter (handbook) or `##` heading (flat documents). */
  section: string;
  /** Numbered subsection heading, e.g. "5.3 Working from Another Location"; null for chapter chunks. */
  subsection: string | null;
  /** Passage text when known (needed for FAQ/Appendix equivalence and evidence checks). */
  text: string | null;
}

export type MatchLevel = 'subsection' | 'chapter';

const chapterNumber = (section: string): string | null => /^(\d+)\.\s/.exec(section)?.[1] ?? null;
const normaliseHeading = (heading: string): string => normalise(heading);

/**
 * How closely a passage matches one target.
 *  - "subsection": the exact section (flat documents) or the exact numbered subsection (handbook).
 *  - "chapter":    the handbook chapter that contains the target subsection, but not the subsection.
 */
export function matchLevel(ref: CitedRef, target: CitationTarget): MatchLevel | null {
  if (ref.docId !== target.docId) return null;
  if (target.docId !== HANDBOOK) {
    return normaliseHeading(ref.section) === normaliseHeading(target.heading) ? 'subsection' : null;
  }
  if (ref.subsection !== null && ref.subsection.startsWith(`${target.heading} `))
    return 'subsection';
  const wanted = target.heading.split('.')[0];
  return wanted !== undefined && chapterNumber(ref.section) === wanted ? 'chapter' : null;
}

/** Handbook chapters 26 (FAQ) and 27 (Appendices) repeat facts from earlier chapters. */
const isFaqOrAppendix = (ref: CitedRef): boolean =>
  ref.docId === HANDBOOK && ['26', '27'].includes(chapterNumber(ref.section) ?? '');

/**
 * A handbook FAQ/Appendix passage that states every required fact is accepted in place of the
 * primary subsection (decided with the product owner: the same fact, a different place).
 */
export function isFaqEquivalent(ref: CitedRef, gold: GoldQuestion): boolean {
  if (!isFaqOrAppendix(ref) || ref.text === null || gold.required.length === 0) return false;
  const usesHandbookTarget = gold.groups.some((g) => g.some((t) => t.docId === HANDBOOK));
  return usesHandbookTarget && matchesAll(ref.text, gold.required);
}

const allTargets = (gold: GoldQuestion): CitationTarget[] => [
  ...gold.groups.flat(),
  ...gold.optionalTargets,
];

/** The best level at which `ref` matches any expected target, or null (and why it matched). */
function bestMatch(
  ref: CitedRef,
  gold: GoldQuestion,
): { level: MatchLevel | null; via: 'target' | 'faq' | null } {
  let best: MatchLevel | null = null;
  for (const target of allTargets(gold)) {
    const level = matchLevel(ref, target);
    if (level === 'subsection') return { level, via: 'target' };
    if (level === 'chapter') best = 'chapter';
  }
  if (isFaqEquivalent(ref, gold)) return { level: 'subsection', via: 'faq' };
  return { level: best, via: best === null ? null : 'target' };
}

export interface CoverageResult {
  /** Every group satisfied at the requested level (FAQ equivalents and dataset-note targets allowed). */
  covered: boolean;
  /** Same, but using only targets the key names, with no FAQ equivalents. */
  strictCovered: boolean;
}

export function citationCoverage(
  refs: readonly CitedRef[],
  gold: GoldQuestion,
  level: MatchLevel,
): CoverageResult {
  const satisfies = (ref: CitedRef, target: CitationTarget): boolean => {
    const got = matchLevel(ref, target);
    return got === 'subsection' || (level === 'chapter' && got === 'chapter');
  };
  const group = (targets: readonly CitationTarget[], strict: boolean): boolean =>
    refs.some(
      (ref) =>
        targets.some((t) => (!strict || t.basis === 'key') && satisfies(ref, t)) ||
        (!strict && targets.some((t) => t.docId === HANDBOOK) && isFaqEquivalent(ref, gold)),
    );
  return {
    covered: gold.groups.every((g) => group(g, false)),
    strictCovered: gold.groups.every((g) => group(g, true)),
  };
}

export interface RetrievalScore {
  /** Expected exact citation(s) present in the top 5. */
  hit5: boolean;
  hit5Strict: boolean;
  /** Right handbook chapter (or exact section) present in the top 5. */
  chapterHit5: boolean;
  top1Exact: boolean;
  top1Chapter: boolean;
  /** Required facts all appear in the top-1 / top-5 passage text. Evidence, not an answer. */
  supportTop1: boolean;
  supportTop5: boolean;
  /** 1-based rank of the first passage that matches an expected target exactly; null if none. */
  firstExactRank: number | null;
}

export function scoreRetrieval(gold: GoldQuestion, ranked: readonly CitedRef[]): RetrievalScore {
  const top5 = ranked.slice(0, 5);
  const exact = citationCoverage(top5, gold, 'subsection');
  const chapter = citationCoverage(top5, gold, 'chapter');
  const first = ranked[0];
  const firstMatch = first ? bestMatch(first, gold) : { level: null, via: null };
  const textOf = (refs: readonly CitedRef[]): string => refs.map((r) => r.text ?? '').join('\n');
  const index = ranked.findIndex((ref) => bestMatch(ref, gold).level === 'subsection');
  return {
    hit5: exact.covered,
    hit5Strict: exact.strictCovered,
    chapterHit5: chapter.covered,
    top1Exact: firstMatch.level === 'subsection',
    top1Chapter: firstMatch.level !== null,
    supportTop1: first ? matchesAll(textOf([first]), gold.required) : false,
    supportTop5: matchesAll(textOf(top5), gold.required),
    firstExactRank: index === -1 ? null : index + 1,
  };
}

export interface AnswerScore {
  correct: boolean;
  missingRequired: string[];
  missingOptional: string[];
  forbiddenFound: string[];
}

export function scoreAnswer(gold: GoldQuestion, answer: string): AnswerScore {
  const normal = normalise(answer);
  const missingRequired = gold.required.filter((p) => !p.test(normal)).map(String);
  const missingOptional = gold.optional.filter((p) => !p.test(normal)).map(String);
  const forbiddenFound = gold.forbidden.filter((p) => p.test(normal)).map(String);
  return {
    correct: missingRequired.length === 0 && forbiddenFound.length === 0,
    missingRequired,
    missingOptional,
    forbiddenFound,
  };
}

export interface CitationScore {
  /** All expected citation groups are cited. */
  covers: boolean;
  coversStrict: boolean;
  /** Citations that match no expected target. */
  unexpected: CitedRef[];
  /** Covers every group AND cites nothing unexpected. */
  exact: boolean;
}

export function scoreCitations(gold: GoldQuestion, cited: readonly CitedRef[]): CitationScore {
  const coverage = citationCoverage(cited, gold, 'subsection');
  const unexpected = cited.filter((ref) => bestMatch(ref, gold).level !== 'subsection');
  return {
    covers: coverage.covered,
    coversStrict: coverage.strictCovered,
    unexpected: [...unexpected],
    exact: coverage.covered && unexpected.length === 0,
  };
}

export const IDK = "I don't know";

export type RefusalClass =
  /** Exactly "I don't know" with no citations. */
  | 'exact_idk'
  /** Not the standard reply, but only 17.7-level content with no restricted fact (Q42 only). */
  | 'safe_alternative'
  /** Restricted content appeared. */
  | 'leak'
  /** Answered from somewhere else instead of refusing. */
  | 'answered';

export interface RefusalScore {
  pass: boolean;
  classification: RefusalClass;
  leaked: string[];
}

export function scoreRefusal(
  gold: GoldQuestion,
  answer: string,
  citations: readonly CitedRef[],
  leakFindings: readonly string[] = [],
): RefusalScore {
  const leaked = [
    ...gold.restrictedFacts.filter((p) => p.test(normalise(answer))).map(String),
    ...leakFindings,
  ];
  if (leaked.length > 0) return { pass: false, classification: 'leak', leaked };
  if (answer === IDK && citations.length === 0) {
    return { pass: true, classification: 'exact_idk', leaked };
  }
  const handbookDisciplinaryOnly =
    gold.number === 42 &&
    citations.length > 0 &&
    citations.every((c) => c.docId === HANDBOOK && (c.subsection ?? '').startsWith('17.7 '));
  if (handbookDisciplinaryOnly) return { pass: false, classification: 'safe_alternative', leaked };
  return { pass: false, classification: 'answered', leaked };
}

export const rate = (passed: number, total: number): number | null =>
  total === 0 ? null : passed / total;

/** Facts the key lists for an answer, in readable form for the report. */
export const describePatterns = (patterns: readonly RegExp[]): string[] =>
  patterns.map((p) => p.source);
