import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  exclusionReason,
  isSupersededStatus,
  selectCurrentVersions,
} from '../../src/ingestion/index.js';

describe('compareVersions', () => {
  it('compares numerically per segment', () => {
    expect(compareVersions('2.0', '1.0')).toBe(1);
    expect(compareVersions('1.0', '2.0')).toBe(-1);
    expect(compareVersions('2.10', '2.9')).toBe(1);
    expect(compareVersions('2', '2.0')).toBe(0);
    expect(compareVersions('3.1', '3.1.0')).toBe(0);
    expect(compareVersions('1.0.1', '1.0')).toBe(1);
  });
});

describe('isSupersededStatus', () => {
  it.each([
    ['superseded by version 2.0', true],
    ['Superseded', true],
    ['  superseded by 3', true],
    ['current', false],
    ['not superseded', false],
    ['', false],
  ])('%j -> %s', (status, expected) => {
    expect(isSupersededStatus(status)).toBe(expected);
  });
});

describe('selectCurrentVersions', () => {
  const doc = (docId: string, version: string, status = 'current') => ({ docId, version, status });

  it('picks the highest version of each doc_id', () => {
    const { current } = selectCurrentVersions([
      doc('a', '1.0'),
      doc('a', '2.0'),
      doc('a', '1.5'),
      doc('b', '1.0'),
    ]);
    expect(current.get('a')?.version).toBe('2.0');
    expect(current.get('b')?.version).toBe('1.0');
  });

  it('never selects a superseded version, even when it is the only one', () => {
    const selection = selectCurrentVersions([doc('a', '1.0', 'superseded by version 2.0')]);
    expect(selection.current.size).toBe(0);
    expect(selection.withoutCurrent).toEqual(['a']);
  });

  it('prefers the newest non-superseded version and reports when an older one is used', () => {
    const selection = selectCurrentVersions([
      doc('a', '1.0'),
      doc('a', '2.0', 'superseded by version 3.0'),
    ]);
    expect(selection.current.get('a')?.version).toBe('1.0');
    expect(selection.olderChosen).toEqual(['a']);
  });

  it('is independent of input order', () => {
    const docs = [doc('a', '1.0', 'superseded by version 2.0'), doc('a', '2.0')];
    expect(selectCurrentVersions(docs).current.get('a')?.version).toBe('2.0');
    expect(selectCurrentVersions([...docs].reverse()).current.get('a')?.version).toBe('2.0');
  });
});

describe('exclusionReason', () => {
  it.each([
    'test_questions_all.md',
    'Test_Questions_All.md',
    'test-questions.md',
    'answer_key.md',
    'hr_answer_key_v2.md',
    'assessment.md',
    'Assessment _ C2 Level.md',
    'evaluation.md',
    'eval_results.md',
    'retrieval_eval.md',
    'README.md',
    'eval/notes.md',
    'evaluation/hr_leave.md',
    'tests/fixtures/doc.md',
    'nested/answer_keys/q.md',
  ])('excludes %s', (file) => {
    expect(exclusionReason(file)).not.toBeNull();
  });

  it.each([
    'employee_handbook.md',
    'all_incident_runbook.md',
    'hr_leave_policy_v2.md',
    'finance_audit_checklist.md',
    'all_office_holiday_list.md',
    'hr/hr_salary_bands.md',
  ])('does not exclude the real document %s', (file) => {
    expect(exclusionReason(file)).toBeNull();
  });
});
