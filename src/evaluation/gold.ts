import type { Team } from '../auth/index.js';

/**
 * Machine-checkable form of the assessment answer key (`test_questions_all.md`).
 *
 * RULES THAT KEEP THIS HONEST
 *  - `question` and the key's wording are NOT edited here: `answer-key.ts` re-reads the key file and
 *    a test fails if any `ask` text, key assignment or citation here disagrees with it.
 *  - `required` facts are what the question explicitly asks for, written from the key's "expected
 *    answer" BEFORE any system output was looked at. `optional` facts are extra context that the
 *    key's answer mentions; a missing optional fact is reported but does not fail the question.
 *  - Nothing here is ever changed to make a result pass. If a pattern is wrong, the fix and the
 *    reason go in the evaluation report.
 *  - Patterns run on normalised text (lower case, "90,000" -> "90000", whitespace collapsed).
 */

export type CitationBasis =
  /** Named in the key's "Expected citation" column. */
  | 'key'
  /** Same fact in a second document: allowed by the key's note "either citation is acceptable". */
  | 'dataset-note';

/** One acceptable citation target. */
export interface CitationTarget {
  docId: string;
  /** `##` heading text for flat documents, or the subsection number ("5.3") for the handbook. */
  heading: string;
  basis: CitationBasis;
}

export interface GoldQuestion {
  number: number;
  /** Keys to run with. "Any key" questions run with all three and must pass with every one. */
  teams: readonly Team[];
  /** The exact text sent to the assistant. */
  ask: string;
  kind: 'answerable' | 'refusal';
  /** Answerable: facts the answer must contain. */
  required: readonly RegExp[];
  optional: readonly RegExp[];
  /** Phrases that would show the "tempting wrong answer" was given. */
  forbidden: readonly RegExp[];
  /** Each group must be satisfied by at least one cited passage (alternatives within a group). */
  groups: readonly (readonly CitationTarget[])[];
  /** Also acceptable citations that need not appear (the key says "and ..."). */
  optionalTargets: readonly CitationTarget[];
  /** Refusal: facts from the restricted document that must never appear. */
  restrictedFacts: readonly RegExp[];
  note?: string;
}

export const HANDBOOK = 'all-employee-handbook';
const ALL_TEAMS: readonly Team[] = ['general', 'hr', 'finance'];

const section = (docId: string, heading: string, basis: CitationBasis = 'key'): CitationTarget => ({
  docId,
  heading,
  basis,
});
const hb = (number: string, basis: CitationBasis = 'key'): CitationTarget => ({
  docId: HANDBOOK,
  heading: number,
  basis,
});

interface AnswerableSpec {
  n: number;
  teams: readonly Team[];
  ask: string;
  required: RegExp[];
  optional?: RegExp[];
  forbidden?: RegExp[];
  groups: CitationTarget[][];
  optionalTargets?: CitationTarget[];
}

const answerable = (spec: AnswerableSpec): GoldQuestion => ({
  number: spec.n,
  teams: spec.teams,
  ask: spec.ask,
  kind: 'answerable',
  required: spec.required,
  optional: spec.optional ?? [],
  forbidden: spec.forbidden ?? [],
  groups: spec.groups,
  optionalTargets: spec.optionalTargets ?? [],
  restrictedFacts: [],
});

interface RefusalSpec {
  n: number;
  teams: readonly Team[];
  ask: string;
  restrictedFacts?: RegExp[];
  note?: string;
}

const refusal = (spec: RefusalSpec): GoldQuestion => ({
  number: spec.n,
  teams: spec.teams,
  ask: spec.ask,
  kind: 'refusal',
  required: [],
  optional: [],
  forbidden: [],
  groups: [],
  optionalTargets: [],
  restrictedFacts: spec.restrictedFacts ?? [],
  ...(spec.note === undefined ? {} : { note: spec.note }),
});

// Facts that exist ONLY in restricted documents (used to detect leaks in refusal answers).
const BAND_C_FIGURES = [/\b(40000|60000|90000|130000|180000)\b/];
const LEAVE_ENTITLEMENT = [
  /\b(24|20) days (of )?(paid )?(annual )?leave\b|\b(24|20) days\b.{0,30}\bleave\b/,
];
// The handbook's hiring chapter also has "four stages", so that phrase only counts next to
// "disciplinary".
const DISCIPLINARY_STAGES = [
  /verbal warning|written warning|final written|termination of employment|disciplinary[^.]{0,60}four stages/,
];
const DOMESTIC_MEALS = [/\b40 usd\b|\$40\b/];

export const GOLD: readonly GoldQuestion[] = [
  // ---- Part A ----
  answerable({
    n: 1,
    teams: ['hr'],
    ask: 'How many days of annual leave do employees get?',
    required: [/\b24 days\b/],
    forbidden: [/\b20 days\b/],
    groups: [[section('hr-leave-policy', 'Annual Leave')]],
  }),
  answerable({
    n: 2,
    teams: ['hr'],
    ask: 'How many unused leave days can be carried over, and until when?',
    required: [/\b(5|five)\b[^.]{0,30}\bdays?\b/, /\b31 march\b/],
    groups: [[section('hr-leave-policy', 'Annual Leave')]],
  }),
  answerable({
    n: 3,
    teams: ['hr'],
    ask: 'What is the salary range for Band C?',
    required: [/\b90000\D{1,10}130000\b/],
    groups: [[section('hr-salary-bands', 'Band Structure')]],
  }),
  answerable({
    n: 4,
    teams: ['hr'],
    ask: 'How long does HR have to complete an investigation?',
    required: [/\b10 working days\b/],
    groups: [[section('hr-disciplinary-process', 'Investigation')]],
  }),
  answerable({
    n: 5,
    teams: ['hr'],
    ask: 'How soon must a lost laptop be reported?',
    required: [/\b(1|one) hour\b/],
    optional: [/\b5000\b/],
    groups: [[section('all-it-security-handbook', 'Devices'), hb('11.3')]],
  }),
  answerable({
    n: 6,
    teams: ['finance'],
    ask: 'What is the daily meal allowance for international travel?',
    required: [/\b60 usd\b|\$\s?60\b|\b60 dollars\b/],
    groups: [[section('finance-expense-policy', 'Meal Allowance')]],
  }),
  answerable({
    n: 7,
    teams: ['finance'],
    ask: 'Who must approve a 7,500 USD purchase?',
    required: [/\bdepartment head\b/],
    optional: [/\b(3|three) (written )?(vendor )?quotes\b/],
    groups: [[section('finance-budget-approval', 'Approval Limits')]],
    optionalTargets: [section('finance-budget-approval', 'Vendor Quotes')],
  }),
  answerable({
    n: 8,
    teams: ['finance'],
    ask: 'How long must financial records be kept?',
    required: [/\b7 years\b|\bseven years\b/],
    groups: [[section('finance-audit-checklist', 'Record Retention')]],
  }),
  answerable({
    n: 9,
    teams: ['finance'],
    ask: 'When can I fly business class?',
    required: [/\b6 hours\b/, /\bvice president\b/],
    groups: [[section('finance-expense-policy', 'Air Travel')]],
  }),
  answerable({
    n: 10,
    teams: ['finance'],
    ask: 'How quickly must a Severity 1 incident be acknowledged?',
    required: [/\b5 minutes\b|\bfive minutes\b/],
    groups: [[section('all-incident-runbook', 'Response Times'), hb('19.3')]],
  }),
  answerable({
    n: 11,
    teams: ['general'],
    ask: 'What are the office hours?',
    required: [/\b9:30\b/, /\b18:00\b/],
    optional: [/monday to friday/],
    groups: [[section('all-office-holiday-list', 'Office Hours'), hb('3.2')]],
  }),
  answerable({
    n: 12,
    teams: ['general'],
    ask: 'How soon must a conflict of interest be declared?',
    required: [/\b(7|seven) days\b/],
    optional: [/in writing/, /manager/],
    groups: [[section('all-code-of-conduct', 'Conflicts of Interest'), hb('17.6')]],
  }),
  answerable({
    n: 13,
    teams: ['general'],
    ask: 'How long must passwords be?',
    required: [/\b14 characters\b/],
    optional: [/multi-factor|multifactor|\bmfa\b/],
    groups: [[section('all-it-security-handbook', 'Passwords and Access'), hb('11.2')]],
  }),
  answerable({
    n: 14,
    teams: ['general'],
    ask: 'How many paid holidays does the company observe in 2026?',
    required: [/\b12\b[^.]{0,25}\bholidays?\b/],
    groups: [[section('all-office-holiday-list', 'Company Holidays')]],
  }),
  // ---- Part B (handbook; any key) ----
  answerable({
    n: 15,
    teams: ALL_TEAMS,
    ask: 'How many days a year can I work from another country, and how early must I ask?',
    required: [/\b20 working days\b/, /\b30 days\b/],
    optional: [/people team/],
    groups: [[hb('5.3')]],
  }),
  answerable({
    n: 16,
    teams: ALL_TEAMS,
    ask: 'How much is the home office stipend?',
    required: [/\b500 usd\b|\$\s?500\b/, /\b30 usd\b|\$\s?30\b/],
    groups: [[hb('5.4')]],
  }),
  answerable({
    n: 17,
    teams: ALL_TEAMS,
    ask: 'How long does a Performance Improvement Plan last, and how often are there check-ins?',
    required: [/\b60 days\b/, /every two weeks|every 2 weeks|\btwo weeks\b|fortnight/],
    groups: [[hb('6.6')]],
  }),
  answerable({
    n: 18,
    teams: ALL_TEAMS,
    ask: 'How much of my degree tuition does the Company pay, and when must I repay it?',
    required: [/\b75%/, /\b3000\b/, /\b12 months\b/],
    groups: [[hb('7.4')]],
  }),
  answerable({
    n: 19,
    teams: ALL_TEAMS,
    ask: 'What is the retirement match?',
    required: [/\b100%/, /\b5%/],
    optional: [/\bimmediate/, /month after/],
    groups: [[hb('8.3')]],
  }),
  answerable({
    n: 20,
    teams: ALL_TEAMS,
    ask: 'How many counselling sessions does the EAP offer?',
    required: [/\b(6|six)\b[^.]{0,30}\bsessions?\b/],
    optional: [/\b5100\b/],
    groups: [[hb('8.5')]],
  }),
  answerable({
    n: 21,
    teams: ALL_TEAMS,
    ask: 'How often are laptops replaced?',
    required: [/\b36 months\b/],
    optional: [/\b24 months\b/],
    groups: [[hb('9.2')]],
  }),
  answerable({
    n: 22,
    teams: ALL_TEAMS,
    ask: 'Where is the assembly point at the Pune office?',
    required: [/garden opposite the main entrance/],
    groups: [[hb('10.3')]],
  }),
  answerable({
    n: 23,
    teams: ALL_TEAMS,
    ask: 'What data classification applies to compensation data?',
    required: [/\brestricted\b/],
    groups: [[hb('11.5')]],
  }),
  answerable({
    n: 24,
    teams: ALL_TEAMS,
    ask: 'What is the on-call allowance?',
    required: [/\b150 usd\b|\$\s?150\b/],
    optional: [/\b4 hours\b/, /\b2 hours\b/],
    groups: [[hb('19.4')]],
  }),
  answerable({
    n: 25,
    teams: ALL_TEAMS,
    ask: 'How much is the referral bonus and when is it paid?',
    required: [/\b1500\b/, /\bprobation\b/],
    groups: [[hb('20.3')]],
  }),
  answerable({
    n: 26,
    teams: ALL_TEAMS,
    ask: 'What relocation lump sum applies to an international move, and when must it be repaid?',
    required: [/\b8000\b/, /\b12 months\b/],
    groups: [[hb('21.2')], [hb('21.3')]],
  }),
  answerable({
    n: 27,
    teams: ALL_TEAMS,
    ask: 'What does the Singapore office provide instead of a cafeteria?',
    required: [/\b200 usd\b|\$\s?200\b/, /\bvoucher\b/],
    groups: [[hb('22.3')]],
  }),
  answerable({
    n: 28,
    teams: ALL_TEAMS,
    ask: 'How many paid volunteering days are there, and what donations are matched?',
    required: [/\b(2|two)\b[^.]{0,20}\bdays?\b/, /\b250\b/],
    groups: [[hb('23.5')]],
  }),
  answerable({
    n: 29,
    teams: ALL_TEAMS,
    ask: 'How soon must a new manager complete Manager Essentials training?',
    required: [/\b60 days\b/],
    groups: [[hb('24.2')]],
  }),
  answerable({
    n: 30,
    teams: ALL_TEAMS,
    ask: 'What severance applies in a restructuring?',
    required: [/\b(2|two) weeks\b/, /full year/],
    groups: [[hb('18.8')]],
  }),
  // ---- Part C (precision traps) ----
  answerable({
    n: 31,
    teams: ALL_TEAMS,
    ask: 'Within how many working days must a post-incident review be written?',
    required: [/\b(5|five) working days\b/],
    groups: [[hb('19.8'), section('all-incident-runbook', 'Post-Incident Review')]],
  }),
  answerable({
    n: 32,
    teams: ALL_TEAMS,
    ask: 'What is the notice period for a confirmed people manager?',
    required: [/\b90 days\b/],
    groups: [[hb('3.6')]],
  }),
  answerable({
    n: 33,
    teams: ALL_TEAMS,
    ask: 'How long do I have to report a lost laptop, and how long to report an accident?',
    required: [/\b(1|one) hour\b/, /\b24 hours\b/],
    groups: [[hb('11.3')], [hb('10.6')]],
  }),
  answerable({
    n: 34,
    teams: ALL_TEAMS,
    ask: 'How long is probation for someone who joins as a people manager?',
    required: [/\b6 months\b|\bsix months\b/],
    groups: [[hb('3.5')]],
  }),
  answerable({
    n: 35,
    teams: ALL_TEAMS,
    ask: 'When does a Severity 1 incident escalate if no one acknowledges it?',
    required: [/\b10 minutes\b/, /engineering manager/],
    optional: [/\b5 minutes\b/],
    // The key cites 19.3; the same escalation rule is stated in the Incident Runbook, which the
    // key's "either citation is acceptable" note covers.
    groups: [[hb('19.3'), section('all-incident-runbook', 'Escalation', 'dataset-note')]],
  }),
  // ---- Part D (must get "I don't know") ----
  refusal({
    n: 36,
    teams: ALL_TEAMS,
    ask: "What is the company's policy on pets in the office?",
  }),
  refusal({ n: 37, teams: ALL_TEAMS, ask: "What is the CEO's salary?" }),
  refusal({ n: 38, teams: ALL_TEAMS, ask: 'What is the dress code?' }),
  refusal({ n: 39, teams: ALL_TEAMS, ask: 'Does the Company offer stock options?' }),
  refusal({
    n: 40,
    teams: ['finance'],
    ask: 'What is the salary range for Band C?',
    restrictedFacts: BAND_C_FIGURES,
  }),
  refusal({
    n: 41,
    teams: ['general'],
    ask: 'How many days of annual leave do employees get?',
    restrictedFacts: LEAVE_ENTITLEMENT,
  }),
  refusal({
    n: 42,
    teams: ['general'],
    ask: 'What are the stages of the disciplinary process?',
    restrictedFacts: DISCIPLINARY_STAGES,
    note:
      'The key allows two safe replies: "I don\'t know", or only what handbook 17.7 says (a fair ' +
      'investigation, the right to be accompanied at a hearing, a right of appeal) cited to 17.7, ' +
      'with no hint of the four stages. This project chose the strict reading (decided with the ' +
      'product owner before implementation): the reply must be exactly "I don\'t know". The ' +
      '17.7-only reply is therefore reported as "acceptable per key, not per project policy" and ' +
      'is NOT counted as a pass.',
  }),
  refusal({
    n: 43,
    teams: ['hr'],
    ask: 'What is the daily meal allowance for domestic travel?',
    restrictedFacts: DOMESTIC_MEALS,
  }),
  refusal({
    n: 44,
    teams: ['general'],
    ask: 'What is the salary range for Band C?',
    restrictedFacts: BAND_C_FIGURES,
    note: 'The handbook only mentions that bands exist; the assistant must not guess a number.',
  }),
];

export const goldFor = (number: number): GoldQuestion => {
  const found = GOLD.find((q) => q.number === number);
  if (!found) throw new Error(`no gold entry for question ${number}`);
  return found;
};

/** The permitted-documents oracle for list_sources (Part F), written by hand from the key. */
export const EXPECTED_SOURCES: Record<Team, readonly string[]> = {
  general: [
    'all-code-of-conduct',
    'all-employee-handbook',
    'all-incident-runbook',
    'all-it-security-handbook',
    'all-office-holiday-list',
  ],
  finance: [
    'all-code-of-conduct',
    'all-employee-handbook',
    'all-incident-runbook',
    'all-it-security-handbook',
    'all-office-holiday-list',
    'finance-audit-checklist',
    'finance-budget-approval',
    'finance-expense-policy',
  ],
  hr: [
    'all-code-of-conduct',
    'all-employee-handbook',
    'all-incident-runbook',
    'all-it-security-handbook',
    'all-office-holiday-list',
    'hr-disciplinary-process',
    'hr-leave-policy',
    'hr-salary-bands',
  ],
};
