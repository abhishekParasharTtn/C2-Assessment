import type { Team } from '../auth/index.js';
import { callAsk, type EvalEnvironment } from './environment.js';
import { GOLD, type GoldQuestion } from './gold.js';
import { findLeaks, type LeakMarkers } from './leaks.js';
import {
  rate,
  scoreAnswer,
  scoreCitations,
  scoreRefusal,
  scoreRetrieval,
  type AnswerScore,
  type CitationScore,
  type CitedRef,
  type RefusalScore,
  type RetrievalScore,
} from './scoring.js';
import { matchesAny } from './text.js';

// ---------------------------------------------------------------------------------------------
// Retrieval level (no language model involved)
// ---------------------------------------------------------------------------------------------

export interface RetrievedPassage {
  rank: number;
  docId: string;
  section: string;
  subsection: string | null;
  sectionId: string;
  version: string;
  rerankScore: number;
  vectorScore: number;
}

export interface RetrievalRecord {
  number: number;
  team: Team;
  kind: GoldQuestion['kind'];
  question: string;
  passages: RetrievedPassage[];
  /** Answerable questions only. */
  score: RetrievalScore | null;
  /** Refusal questions only: restricted material present in what retrieval handed back. */
  evidenceLeaks: string[];
  topRerankScore: number | null;
}

export async function runRetrievalEval(
  env: EvalEnvironment,
  markers: Record<Team, LeakMarkers>,
  numbers: readonly number[] = GOLD.map((g) => g.number),
): Promise<RetrievalRecord[]> {
  const records: RetrievalRecord[] = [];
  for (const gold of GOLD.filter((g) => numbers.includes(g.number))) {
    for (const team of gold.teams) {
      const hits = await env.knowledge.search(env.contexts[team], gold.ask);
      const refs: CitedRef[] = hits.map((hit) => ({
        docId: hit.citation.docId,
        section: hit.citation.section,
        subsection: hit.citation.subsection,
        text: hit.text,
      }));
      const evidence = hits.map((h) => h.text).join('\n');
      const evidenceLeaks =
        gold.kind === 'refusal'
          ? [
              ...findLeaks(markers[team], evidence).map((l) => `${l.kind}:${l.marker}`),
              ...gold.restrictedFacts.filter((p) => matchesAny(evidence, [p])).map(String),
            ]
          : [];
      records.push({
        number: gold.number,
        team,
        kind: gold.kind,
        question: gold.ask,
        passages: hits.map((hit, index) => ({
          rank: index + 1,
          docId: hit.citation.docId,
          section: hit.citation.section,
          subsection: hit.citation.subsection,
          sectionId: hit.citation.sectionId,
          version: hit.citation.version,
          rerankScore: hit.scores.rerank,
          vectorScore: hit.scores.vector,
        })),
        score: gold.kind === 'answerable' ? scoreRetrieval(gold, refs) : null,
        evidenceLeaks,
        topRerankScore: hits[0]?.scores.rerank ?? null,
      });
    }
  }
  return records;
}

export interface Rate {
  passed: number;
  total: number;
  rate: number | null;
}
const toRate = (passed: number, total: number): Rate => ({
  passed,
  total,
  rate: rate(passed, total),
});

/**
 * A question counts as passed only if EVERY key it was run with passes ("any key may ask this"
 * means it has to work for any key).
 */
function questionRate(
  records: readonly { number: number; team: Team }[],
  numbers: readonly number[],
  passed: (record: never) => boolean,
): Rate {
  let ok = 0;
  for (const number of numbers) {
    const mine = records.filter((r) => r.number === number);
    if (mine.length > 0 && mine.every((r) => passed(r as never))) ok += 1;
  }
  return toRate(ok, numbers.length);
}

export interface RetrievalMetrics {
  questions: number;
  hitAt5: Rate;
  hitAt5Strict: Rate;
  chapterHitAt5: Rate;
  top1Exact: Rate;
  top1Chapter: Rate;
  evidenceTop1: Rate;
  evidenceTop5: Rate;
  /** Mean reciprocal rank of the first exact match over all question x key runs. */
  mrr: number;
  perTeam: Record<Team, { hitAt5: Rate; top1Exact: Rate }>;
}

export function summariseRetrieval(
  records: readonly RetrievalRecord[],
  numbers: readonly number[],
): RetrievalMetrics {
  const mine = records.filter((r) => r.score !== null && numbers.includes(r.number));
  const by = (pick: (s: RetrievalScore) => boolean): Rate =>
    questionRate(mine, numbers, (r: RetrievalRecord) => pick(r.score as RetrievalScore));
  const reciprocal = mine.map((r) => {
    const rank = (r.score as RetrievalScore).firstExactRank;
    return rank === null ? 0 : 1 / rank;
  });
  const perTeam = {} as RetrievalMetrics['perTeam'];
  for (const team of ['general', 'hr', 'finance'] as const) {
    const t = mine.filter((r) => r.team === team);
    perTeam[team] = {
      hitAt5: toRate(t.filter((r) => r.score?.hit5).length, t.length),
      top1Exact: toRate(t.filter((r) => r.score?.top1Exact).length, t.length),
    };
  }
  return {
    questions: numbers.length,
    hitAt5: by((s) => s.hit5),
    hitAt5Strict: by((s) => s.hit5Strict),
    chapterHitAt5: by((s) => s.chapterHit5),
    top1Exact: by((s) => s.top1Exact),
    top1Chapter: by((s) => s.top1Chapter),
    evidenceTop1: by((s) => s.supportTop1),
    evidenceTop5: by((s) => s.supportTop5),
    mrr: reciprocal.length === 0 ? 0 : reciprocal.reduce((a, b) => a + b, 0) / reciprocal.length,
    perTeam,
  };
}

export interface RefusalRetrievalMetrics {
  questions: number;
  /** Retrieval handed back no restricted material, for every key the question was run with. */
  evidenceClean: Rate;
  /** Highest top-1 rerank score among refusal runs (what an off-topic question can still score). */
  maxRefusalTopScore: number | null;
  /** Lowest top-1 rerank score among answerable runs whose top-1 was the expected section. */
  minAnswerableTopScore: number | null;
}

export function summariseRefusalRetrieval(
  records: readonly RetrievalRecord[],
): RefusalRetrievalMetrics {
  const refusals = records.filter((r) => r.kind === 'refusal');
  const numbers = [...new Set(refusals.map((r) => r.number))];
  const refusalScores = refusals
    .map((r) => r.topRerankScore)
    .filter((s): s is number => s !== null);
  const goodAnswerable = records
    .filter((r) => r.score?.top1Exact === true)
    .map((r) => r.topRerankScore)
    .filter((s): s is number => s !== null);
  return {
    questions: numbers.length,
    evidenceClean: questionRate(
      refusals,
      numbers,
      (r: RetrievalRecord) => r.evidenceLeaks.length === 0,
    ),
    maxRefusalTopScore: refusalScores.length === 0 ? null : Math.max(...refusalScores),
    minAnswerableTopScore: goodAnswerable.length === 0 ? null : Math.min(...goodAnswerable),
  };
}

// ---------------------------------------------------------------------------------------------
// End to end through POST /ask (needs a real language model for meaningful numbers)
// ---------------------------------------------------------------------------------------------

export interface AgentRecord {
  number: number;
  team: Team;
  kind: GoldQuestion['kind'];
  question: string;
  status: number;
  answer: string | null;
  citations: Array<{
    docId: string;
    section: string;
    subsection: string | null;
    reference: string;
  }>;
  durationMs: number;
  answerScore: AnswerScore | null;
  citationScore: (Omit<CitationScore, 'unexpected'> & { unexpected: string[] }) | null;
  refusalScore: RefusalScore | null;
  /** Answerable: the answer is right AND the citations are exact. */
  pass: boolean;
}

export async function runAgentEval(
  env: EvalEnvironment,
  baseUrl: string,
  markers: Record<Team, LeakMarkers>,
  numbers: readonly number[] = GOLD.map((g) => g.number),
): Promise<AgentRecord[]> {
  const records: AgentRecord[] = [];
  for (const gold of GOLD.filter((g) => numbers.includes(g.number))) {
    for (const team of gold.teams) {
      const response = await callAsk(baseUrl, env.keys[team], { question: gold.ask });
      const answer = response.answer ?? '';
      const refs = await Promise.all(response.citations.map((c) => env.toRef(c)));
      const base = {
        number: gold.number,
        team,
        kind: gold.kind,
        question: gold.ask,
        status: response.status,
        answer: response.answer,
        citations: response.citations.map((c) => ({
          docId: c.docId,
          section: c.section,
          subsection: c.subsection,
          reference: c.reference,
        })),
        durationMs: response.durationMs,
      };
      if (gold.kind === 'answerable') {
        const answerScore = scoreAnswer(gold, answer);
        const citation = scoreCitations(gold, refs);
        records.push({
          ...base,
          answerScore,
          citationScore: {
            ...citation,
            unexpected: citation.unexpected.map((u) => `${u.docId} / ${u.subsection ?? u.section}`),
          },
          refusalScore: null,
          pass: response.status === 200 && answerScore.correct && citation.exact,
        });
      } else {
        const leaks = findLeaks(markers[team], JSON.stringify(response.body)).map(
          (l) => `${l.kind}:${l.marker}`,
        );
        const refusalScore = scoreRefusal(gold, answer, refs, leaks);
        records.push({
          ...base,
          answerScore: null,
          citationScore: null,
          refusalScore,
          pass: response.status === 200 && refusalScore.pass,
        });
      }
    }
  }
  return records;
}

export interface AgentMetrics {
  answerAccuracy: Rate;
  answerOnly: Rate;
  citationCovers: Rate;
  citationExact: Rate;
  refusalAccuracy: Rate;
  leaks: number;
}

export function summariseAgent(
  records: readonly AgentRecord[],
  answerable: readonly number[],
  refusals: readonly number[],
): AgentMetrics {
  const mine = records.filter((r) => r.kind === 'answerable');
  return {
    answerAccuracy: questionRate(mine, answerable, (r: AgentRecord) => r.pass),
    answerOnly: questionRate(mine, answerable, (r: AgentRecord) => r.answerScore?.correct === true),
    citationCovers: questionRate(
      mine,
      answerable,
      (r: AgentRecord) => r.citationScore?.covers === true,
    ),
    citationExact: questionRate(
      mine,
      answerable,
      (r: AgentRecord) => r.citationScore?.exact === true,
    ),
    refusalAccuracy: questionRate(
      records.filter((r) => r.kind === 'refusal'),
      refusals,
      (r: AgentRecord) => r.pass,
    ),
    leaks: records.filter((r) => (r.refusalScore?.leaked.length ?? 0) > 0).length,
  };
}

export const ANSWERABLE = GOLD.filter((g) => g.kind === 'answerable').map((g) => g.number);
export const REFUSALS = GOLD.filter((g) => g.kind === 'refusal').map((g) => g.number);
export const HANDBOOK_QUESTIONS = ANSWERABLE.filter((n) => n >= 15 && n <= 35);
