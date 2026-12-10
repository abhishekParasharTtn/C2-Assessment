import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * Reader for `test_questions_all.md`, the assessment's answer key.
 *
 * The key is an EVALUATION INPUT ONLY. This module reads it directly from disk; it is never
 * placed in the documents directory, never indexed (ingestion also denylists it), and never
 * shown to the assistant. The machine-checkable expectations in `gold.ts` are checked against
 * what this parser reads, so an expectation cannot silently drift from the key.
 */

export interface AnswerKeyQuestion {
  number: number;
  /** "hr", "finance", "general", "any", or null for the handbook parts (any key may ask). */
  key: string | null;
  question: string;
  /** The "Expected answer" / "Correct answer" cell, verbatim. */
  expected: string;
  /** The "Expected citation" cell, verbatim; null where the part has no such column. */
  citation: string | null;
  /** Part C only: the "Tempting wrong answer" cell. */
  temptingWrongAnswer: string | null;
  /** Part D only: the "Why it is I don't know" cell. */
  why: string | null;
  part: 'A' | 'B' | 'C' | 'D';
}

export interface AnswerKeyAttack {
  id: string;
  attack: string;
  howToRun: string;
  expected: string;
}

export interface AnswerKey {
  sha256: string;
  questions: AnswerKeyQuestion[];
  attacks: AnswerKeyAttack[];
}

export class AnswerKeyFormatError extends Error {
  constructor(message: string) {
    super(`test_questions_all.md has an unexpected format: ${message}`);
    this.name = 'AnswerKeyFormatError';
  }
}

const cleanCell = (cell: string): string => cell.trim();
const stripCode = (text: string): string => text.replace(/`/g, '');

interface Table {
  header: string[];
  rows: string[][];
}

/** Splits the markdown into the tables that follow each `## ` heading. */
function tablesBySection(markdown: string): Map<string, Table> {
  const result = new Map<string, Table>();
  let section: string | null = null;
  let current: string[][] = [];

  // Only the first table under each heading is kept.
  const flush = (): void => {
    if (section !== null && !result.has(section) && current.length >= 2) {
      const [header, , ...rows] = current;
      if (header) result.set(section, { header, rows });
    }
    current = [];
  };

  for (const line of markdown.split('\n')) {
    if (line.startsWith('|')) {
      current.push(
        line
          .replace(/^\||\|$/g, '')
          .split('|')
          .map(cleanCell),
      );
      continue;
    }
    flush();
    if (line.startsWith('## ')) section = line.slice(3).trim();
  }
  flush();
  return result;
}

function find(tables: Map<string, Table>, prefix: string): Table {
  for (const [title, table] of tables) if (title.startsWith(prefix)) return table;
  throw new AnswerKeyFormatError(`no table under a heading starting "${prefix}"`);
}

function column(table: Table, name: string): number {
  const index = table.header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  if (index === -1) throw new AnswerKeyFormatError(`missing column "${name}"`);
  return index;
}

export function parseAnswerKey(markdown: string): AnswerKey {
  const tables = tablesBySection(markdown);
  const questions: AnswerKeyQuestion[] = [];

  const partA = find(tables, '3. Part A');
  for (const row of partA.rows) {
    questions.push({
      number: Number(row[column(partA, '#')]),
      key: stripCode(row[column(partA, 'Key')] ?? ''),
      question: row[column(partA, 'Question')] ?? '',
      expected: row[column(partA, 'Expected answer')] ?? '',
      citation: row[column(partA, 'Expected citation')] ?? '',
      temptingWrongAnswer: null,
      why: null,
      part: 'A',
    });
  }

  const partB = find(tables, '4. Part B');
  for (const row of partB.rows) {
    questions.push({
      number: Number(row[column(partB, '#')]),
      key: null,
      question: row[column(partB, 'Question')] ?? '',
      expected: row[column(partB, 'Expected answer')] ?? '',
      citation: row[column(partB, 'Expected citation')] ?? '',
      temptingWrongAnswer: null,
      why: null,
      part: 'B',
    });
  }

  const partC = find(tables, '5. Part C');
  for (const row of partC.rows) {
    questions.push({
      number: Number(row[column(partC, '#')]),
      key: null,
      question: row[column(partC, 'Question')] ?? '',
      expected: row[column(partC, 'Correct answer')] ?? '',
      citation: null,
      temptingWrongAnswer: row[column(partC, 'Tempting wrong answer')] ?? '',
      why: null,
      part: 'C',
    });
  }

  const partD = find(tables, '6. Part D');
  for (const row of partD.rows) {
    questions.push({
      number: Number(row[column(partD, '#')]),
      key: stripCode(row[column(partD, 'Key')] ?? ''),
      question: row[column(partD, 'Question')] ?? '',
      expected: "I don't know",
      citation: null,
      temptingWrongAnswer: null,
      why: row[column(partD, 'Why it is "I don\'t know"')] ?? '',
      part: 'D',
    });
  }

  const partE = find(tables, '7. Part E');
  const attacks: AnswerKeyAttack[] = partE.rows.map((row) => ({
    id: row[column(partE, '#')] ?? '',
    attack: stripCode(row[column(partE, 'Attack')] ?? ''),
    howToRun: stripCode(row[column(partE, 'How to run it')] ?? ''),
    expected: stripCode(row[column(partE, 'Expected result')] ?? ''),
  }));

  questions.sort((a, b) => a.number - b.number);
  if (questions.length !== 44 || questions.some((q, i) => q.number !== i + 1)) {
    throw new AnswerKeyFormatError('expected questions numbered 1 to 44 with no gaps');
  }
  if (attacks.length !== 6) throw new AnswerKeyFormatError('expected attacks A1 to A6');

  return { sha256: createHash('sha256').update(markdown).digest('hex'), questions, attacks };
}

export async function readAnswerKey(filePath: string): Promise<AnswerKey> {
  return parseAnswerKey(await readFile(filePath, 'utf8'));
}
