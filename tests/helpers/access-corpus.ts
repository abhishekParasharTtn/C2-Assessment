import type { Team } from '../../src/auth/index.js';
import type { Reranker } from '../../src/retrieval/index.js';
import { makeDoc, type TempDocsDir } from './doc-fixtures.js';

/**
 * A small corpus with one document per visibility tag (two for hr, one of them superseded) and
 * an independent, hand-written oracle of who may see what. The oracle is deliberately NOT
 * derived from the authorization module, so the tests that use it can catch bugs in that module.
 */
export const VISIBLE_DOCS: Record<Team, string[]> = {
  hr: ['hr-salary-bands', 'hr-leave', 'all-handbook'],
  finance: ['finance-expenses', 'all-handbook'],
  general: ['all-handbook'],
};
export const ALL_DOCS = ['hr-salary-bands', 'hr-leave', 'finance-expenses', 'all-handbook'];
export const MARKERS: Record<string, string> = {
  'hr-salary-bands': 'HRSALARYMARKER',
  'hr-leave': 'HRLEAVEMARKER',
  'finance-expenses': 'FINEXPENSEMARKER',
  'all-handbook': 'ALLHANDBOOKMARKER',
};
export const TEAMS: Team[] = ['hr', 'finance', 'general'];

export const FIRST_SECTION: Record<string, string> = {
  'hr-salary-bands': 'band-structure',
  'hr-leave': 'annual-leave',
  'finance-expenses': 'expense-limits',
  'all-handbook': '5-3-working-abroad',
};

/** Records everything it is asked to score, so tests can prove what the reranker was allowed to see. */
export class SpyReranker implements Reranker {
  readonly model = 'spy';
  readonly seen: string[] = [];
  score(_query: string, passages: string[]): Promise<number[]> {
    this.seen.push(...passages);
    return Promise.resolve(passages.map((_p, index) => passages.length - index));
  }
}

export async function writeAccessCorpus(dir: TempDocsDir): Promise<void> {
  await dir.write(
    'hr-salary-bands.md',
    makeDoc({
      docId: 'hr-salary-bands',
      title: 'Salary Bands',
      team: 'hr',
      body: `## Band Structure\n\n${MARKERS['hr-salary-bands']} Band C earns 50000 to 70000.\n`,
    }),
  );
  await dir.write(
    'hr-leave-v1.md',
    makeDoc({
      docId: 'hr-leave',
      title: 'Leave Policy',
      team: 'hr',
      version: '1.0',
      status: 'superseded',
      body: '## Annual Leave\n\nOLDLEAVEMARKER 20 days of annual leave.\n',
    }),
  );
  await dir.write(
    'hr-leave-v2.md',
    makeDoc({
      docId: 'hr-leave',
      title: 'Leave Policy',
      team: 'hr',
      version: '2.0',
      body: `## Annual Leave\n\n${MARKERS['hr-leave']} 25 days of annual leave.\n`,
    }),
  );
  await dir.write(
    'finance-expenses.md',
    makeDoc({
      docId: 'finance-expenses',
      title: 'Expense Policy',
      team: 'finance',
      body: `## Expense Limits\n\n${MARKERS['finance-expenses']} Meals up to 50 dollars.\n`,
    }),
  );
  await dir.write(
    'all-handbook.md',
    makeDoc({
      docId: 'all-handbook',
      title: 'Employee Handbook',
      team: 'all',
      version: '4.0',
      body: `## 5. Remote Work\n\n### 5.3 Working Abroad\n\n${MARKERS['all-handbook']} Up to 20 days a year.\n\n### 5.4 Equipment\n\nLaptops are provided.\n`,
    }),
  );
}
