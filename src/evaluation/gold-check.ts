import type { Team } from '../auth/index.js';
import type { AnswerKey, AnswerKeyQuestion } from './answer-key.js';
import { GOLD, HANDBOOK, type CitationTarget, type GoldQuestion } from './gold.js';
import type { SourceDocument } from './leaks.js';
import { matchesAll } from './text.js';

/**
 * Consistency checks between the machine-checkable gold data, the answer key it was written
 * from, and the source documents. They guard against the two ways an evaluation quietly goes
 * wrong: the expectations drifting away from the key, and expectations that no correct answer
 * could ever satisfy.
 */

const ALL: readonly Team[] = ['general', 'hr', 'finance'];

/**
 * Where the key names a document in prose instead of citing a section heading (Q31: "or the
 * Incident Runbook"), the section inside that document is taken from the dataset itself.
 */
const KEY_DOCUMENT_NAMES: Readonly<Record<string, RegExp>> = {
  'all-incident-runbook': /incident runbook/i,
};

function expectedTeams(row: AnswerKeyQuestion): readonly Team[] {
  if (row.key === null || row.key === 'any') return ALL;
  return [row.key as Team];
}

/** Text of the section a target points to, read straight from the source file. */
export function targetText(
  sources: readonly SourceDocument[],
  target: CitationTarget,
): string | null {
  const doc = sources.find((d) => d.docId === target.docId && !d.superseded);
  if (doc === undefined) return null;
  const lines = doc.body.split('\n');
  const isHeading = (line: string): boolean =>
    target.docId === HANDBOOK
      ? line.startsWith(`### ${target.heading} `)
      : line === `## ${target.heading}`;
  const start = lines.findIndex(isHeading);
  if (start === -1) return null;
  const stopAt = target.docId === HANDBOOK ? /^#{2,3} / : /^## /;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => stopAt.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

export function verifyGold(key: AnswerKey, sources: readonly SourceDocument[]): string[] {
  const problems: string[] = [];
  const byNumber = new Map(key.questions.map((q) => [q.number, q]));

  if (GOLD.length !== 44) problems.push(`gold has ${GOLD.length} questions, expected 44`);
  for (const gold of GOLD) {
    const row = byNumber.get(gold.number);
    if (row === undefined) {
      problems.push(`Q${gold.number}: not in the answer key`);
      continue;
    }
    const where = `Q${gold.number}`;

    // The question that is asked must be the key's question, word for word (the key may append
    // a parenthetical note, as it does for Q44).
    if (row.question !== gold.ask && !row.question.startsWith(`${gold.ask} (`)) {
      problems.push(`${where}: asks "${gold.ask}" but the key says "${row.question}"`);
    }
    const expectedKind = row.part === 'D' ? 'refusal' : 'answerable';
    if (gold.kind !== expectedKind)
      problems.push(`${where}: kind ${gold.kind}, key part ${row.part}`);
    const wanted = [...expectedTeams(row)].sort().join(',');
    if ([...gold.teams].sort().join(',') !== wanted) {
      problems.push(
        `${where}: runs with [${[...gold.teams].join(',')}] but the key says ${row.key ?? 'any key'}`,
      );
    }

    // Every citation the key names must be present in gold, and every gold target not marked as
    // an extra allowed by the dataset note must be traceable to the key's own words.
    const keyText = `${row.citation ?? ''} ${row.expected}`;
    for (const target of [...gold.groups.flat(), ...gold.optionalTargets]) {
      if (target.basis !== 'key') continue;
      const mention =
        target.docId === HANDBOOK
          ? new RegExp(`(^|[^0-9.])${target.heading.replace('.', '\\.')}([^0-9]|$)`)
          : new RegExp(target.heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const named = KEY_DOCUMENT_NAMES[target.docId]?.test(keyText) === true;
      if (!mention.test(keyText) && !named) {
        problems.push(
          `${where}: target ${target.docId} / ${target.heading} is not named by the key`,
        );
      }
    }

    if (gold.kind !== 'answerable') continue;

    // Satisfiability: the cited section(s) must contain every required fact, otherwise no
    // correct, grounded answer could ever pass.
    for (const group of gold.groups) {
      const texts = group.map((t) => targetText(sources, t));
      if (texts.some((t) => t === null)) {
        problems.push(`${where}: a citation target does not exist in the documents`);
      }
    }
    const primaryText = gold.groups
      .map((group) => group.map((t) => targetText(sources, t) ?? '')[0] ?? '')
      .concat(gold.optionalTargets.map((t) => targetText(sources, t) ?? ''))
      .join('\n');
    if (!matchesAll(primaryText, gold.required)) {
      const missing = gold.required.filter((p) => !matchesAll(primaryText, [p])).map(String);
      problems.push(
        `${where}: required fact(s) not found in the cited section(s): ${missing.join(' ')}`,
      );
    }
  }
  for (const number of [...byNumber.keys()]) {
    if (!GOLD.some((g) => g.number === number))
      problems.push(`Q${number}: in the key but not in gold`);
  }
  return problems;
}

export const goldQuestionCount = (kind: GoldQuestion['kind']): number =>
  GOLD.filter((g) => g.kind === kind).length;
