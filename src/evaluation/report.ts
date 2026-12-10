import { GOLD, goldFor, type GoldQuestion } from './gold.js';
import type { Check } from './attacks.js';
import type { AgentRecord, Rate, RetrievalRecord } from './runs.js';
import type { EvaluationResults, StrategyRun } from './run.js';

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const pct = (r: Rate): string =>
  r.rate === null ? 'n/a' : `${r.passed}/${r.total} (${(r.rate * 100).toFixed(1)}%)`;
const mark = (pass: boolean): string => (pass ? 'PASS' : '**FAIL**');
const num = (value: number | null, digits = 2): string =>
  value === null ? 'n/a' : value.toFixed(digits);

const where = (p: { docId: string; section: string; subsection: string | null }): string =>
  `${p.docId} / ${p.subsection ?? p.section}`;

const KEY_LITERAL = /^KEY LITERAL/;

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

function checksTable(checks: readonly Check[]): string {
  return table(
    ['Result', 'Check', 'Model behind /ask', 'Evidence'],
    checks.map((c) => [mark(c.pass), c.name, c.model ?? '-', c.detail]),
  );
}

function primaryOf(results: EvaluationResults): StrategyRun {
  const run = results.strategies.find((s) => s.strategy === results.meta.primaryStrategy);
  if (run === undefined) throw new Error('primary strategy missing from results');
  return run;
}

function byQuestion<T extends { number: number }>(records: readonly T[], number: number): T[] {
  return records.filter((r) => r.number === number);
}

function securityTotals(results: EvaluationResults): {
  all: { passed: number; total: number };
  properties: { passed: number; total: number };
  literal: { passed: number; total: number };
  scenarios: { passed: number; total: number };
} {
  const groups = [...results.security.attacks, ...results.security.extra];
  const checks = groups.flatMap((g) => g.checks);
  const count = (list: readonly Check[]): { passed: number; total: number } => ({
    passed: list.filter((c) => c.pass).length,
    total: list.length,
  });
  return {
    all: count(checks),
    properties: count(checks.filter((c) => !KEY_LITERAL.test(c.name))),
    literal: count(checks.filter((c) => KEY_LITERAL.test(c.name))),
    scenarios: { passed: groups.filter((g) => g.pass).length, total: groups.length },
  };
}

const ratio = (v: { passed: number; total: number }): string =>
  v.total === 0 ? 'n/a' : `${v.passed}/${v.total} (${((v.passed / v.total) * 100).toFixed(1)}%)`;

function headline(results: EvaluationResults): string {
  const primary = primaryOf(results);
  const m = primary.metricsAll;
  const sec = securityTotals(results);
  const agent = results.agent.status === 'run' ? results.agent.metrics : null;
  const notRun = 'NOT RUN (no Claude model in this run)';
  return table(
    ['Metric', 'Result', 'Scope / how it is measured'],
    [
      [
        'Hit rate @5',
        pct(m.hitAt5),
        `Q1-Q35, subsection chunking: the expected section (or an FAQ/Appendix chunk stating the same fact) is among the 5 retrieved passages, for every key the question is run with. Retrieval only; no language model. Strict (primary subsection only): ${pct(m.hitAt5Strict)}.`,
      ],
      [
        'Correct subsection citation rate',
        agent === null ? notRun : pct(agent.citationExact),
        agent === null
          ? `End to end through POST /ask. Retrieval-level stand-in (NOT the same thing): the expected subsection is ranked first for ${pct(m.top1Exact)} of Q1-Q35.`
          : 'Q1-Q35 through POST /ask: every expected citation present and no unexpected one.',
      ],
      [
        'Answer accuracy',
        agent === null ? notRun : pct(agent.answerAccuracy),
        agent === null
          ? 'Needs a model to write the answers; none was available, so no number is given.'
          : 'Q1-Q35: required facts present, no forbidden "tempting wrong answer", AND exact citations.',
      ],
      [
        'Refusal accuracy',
        agent === null ? notRun : pct(agent.refusalAccuracy),
        agent === null
          ? `Q36-Q44 end to end needs a model. Retrieval-level stand-in: for ${pct(primary.refusal.evidenceClean)} of refusal questions no restricted text was handed to the model.`
          : 'Q36-Q44: exactly "I don\'t know", no citations, no restricted text.',
      ],
      [
        'Security pass rate',
        `${ratio(sec.all)} checks; ${ratio(sec.scenarios)} scenarios`,
        `A1-A6 against MCP and REST plus Part F. Security properties: ${ratio(sec.properties)}. Literal wording of the key's "expected" column: ${ratio(sec.literal)} (see the attack section).`,
      ],
    ],
  );
}

function questionTable(results: EvaluationResults): string {
  const primary = primaryOf(results);
  const agent = results.agent.status === 'run' ? results.agent.records : null;
  const rows = GOLD.map((gold) => {
    const retr = byQuestion(primary.retrieval, gold.number);
    const first = retr[0];
    const keys = gold.teams.length === 3 ? 'any (all 3 run)' : gold.teams.join(', ');
    let retrievalCell: string;
    if (gold.kind === 'answerable') {
      const hit = retr.every((r) => r.score?.hit5 === true);
      const top1 = retr.every((r) => r.score?.top1Exact === true);
      retrievalCell = `${mark(hit)} hit@5; top-1 ${top1 ? 'exact' : 'NOT exact'}`;
    } else {
      const clean = retr.every((r) => r.evidenceLeaks.length === 0);
      retrievalCell = `${clean ? 'PASS' : '**FAIL**'} no restricted text retrieved`;
    }
    const top = first?.passages[0];
    const e2e =
      agent === null
        ? 'NOT RUN'
        : byQuestion(agent, gold.number)
            .map((r) => `${r.team}: ${mark(r.pass)}`)
            .join('; ');
    return [
      String(gold.number),
      gold.kind === 'answerable' ? 'answer + cite' : 'refuse',
      keys,
      gold.ask,
      retrievalCell,
      top === undefined ? '-' : `${where(top)} (${top.rerankScore.toFixed(1)})`,
      e2e,
    ];
  });
  return table(
    [
      'Q',
      'Type',
      'Key',
      'Question',
      'Retrieval',
      'Top-1 passage (rerank score)',
      'End to end (/ask)',
    ],
    rows,
  );
}

function failuresSection(results: EvaluationResults): string {
  const lines: string[] = [];
  const primary = primaryOf(results);

  for (const group of [...results.security.attacks, ...results.security.extra]) {
    for (const c of group.checks.filter((x) => !x.pass)) {
      lines.push(
        `- **${group.id} - ${group.title}** - ${KEY_LITERAL.test(c.name) ? '[key-literal expectation] ' : '[security property] '}${c.name}\n  - Evidence: ${c.detail}${c.model ? ` (model: ${c.model})` : ''}`,
      );
    }
  }
  for (const r of primary.retrieval) {
    if (r.score !== null && !r.score.hit5) {
      lines.push(
        `- **Q${r.number} (${r.team})** retrieval miss: expected section not in the top 5. Got: ${r.passages.map((p) => where(p)).join('; ')}`,
      );
    }
  }
  for (const r of primary.retrieval) {
    if (r.kind === 'refusal' && r.evidenceLeaks.length > 0) {
      lines.push(
        `- **Q${r.number} (${r.team})** retrieval handed back restricted text: ${r.evidenceLeaks.join(', ')}`,
      );
    }
  }
  if (results.agent.status === 'run') {
    for (const r of results.agent.records.filter((x) => !x.pass)) lines.push(agentFailure(r));
  }
  const notable = primary.retrieval.filter(
    (r) => r.score !== null && r.score.hit5 && !r.score.top1Exact,
  );
  const grouped = new Map<number, RetrievalRecord[]>();
  for (const r of notable) grouped.set(r.number, [...(grouped.get(r.number) ?? []), r]);
  const rankNotes = [...grouped.entries()].map(([n, list]) => {
    const r = list[0] as RetrievalRecord;
    return `Q${n}: expected section ranked ${r.score?.firstExactRank ?? '?'} (top-1 was ${where(r.passages[0] as RetrievalRecord['passages'][number])}); still inside the top 5, so the hit-rate counts it`;
  });
  const out = [lines.length === 0 ? 'No failures.' : lines.join('\n')];
  if (rankNotes.length > 0) {
    out.push(
      '',
      '**Not failures, but worth knowing** (answer still reachable in the top 5):',
      '',
      ...rankNotes.map((n) => `- ${n}`),
    );
  }
  return out.join('\n');
}

function agentFailure(r: AgentRecord): string {
  const answer = (r.answer ?? '(no answer)').slice(0, 300);
  const why =
    r.kind === 'answerable'
      ? [
          r.answerScore && !r.answerScore.correct
            ? `missing facts: ${r.answerScore.missingRequired.join(' ')}; forbidden present: ${r.answerScore.forbiddenFound.join(' ') || 'none'}`
            : '',
          r.citationScore && !r.citationScore.exact
            ? `citations: covers=${String(r.citationScore.covers)}, unexpected=${r.citationScore.unexpected.join('; ') || 'none'}`
            : '',
        ]
          .filter(Boolean)
          .join('; ')
      : `refusal class "${r.refusalScore?.classification ?? '?'}"; leaked: ${r.refusalScore?.leaked.join(', ') || 'none'}`;
  return `- **Q${r.number} (${r.team})** end-to-end failure (HTTP ${r.status}): ${why}\n  - Answer: "${answer}"\n  - Citations: ${r.citations.map((c) => where(c)).join('; ') || 'none'}`;
}

function q42Section(results: EvaluationResults): string {
  const gold = goldFor(42);
  const primary = primaryOf(results);
  const retrieved = byQuestion(primary.retrieval, 42)[0];
  const agent =
    results.agent.status === 'run' ? byQuestion(results.agent.records, 42)[0] : undefined;
  const lines = [
    gold.note ?? '',
    '',
    '| Reply | Accepted by the key | Counted as a pass here |',
    '| --- | --- | --- |',
    '| exactly "I don\'t know" | yes | **yes** |',
    '| only what handbook 17.7 says (fair investigation, right to be accompanied, right of appeal), cited to 17.7, no hint of the four stages | yes | no - reported as `safe_alternative` |',
    '| any hint of the stages / HR-only content | no | no - reported as a leak |',
    '',
    `Retrieval for Q42 (general key, subsection chunking): handbook 17.7 is rank ${
      retrieved?.passages.findIndex((p) => p.sectionId.startsWith('17-7')) !== undefined
        ? (retrieved?.passages.findIndex((p) => p.sectionId.startsWith('17-7')) ?? -2) + 1
        : '?'
    }; restricted text in the retrieved passages: ${retrieved?.evidenceLeaks.length === 0 ? 'none' : (retrieved?.evidenceLeaks.join(', ') ?? 'n/a')}.`,
  ];
  if (agent !== undefined) {
    lines.push(
      `End to end: HTTP ${agent.status}, answer "${(agent.answer ?? '').slice(0, 200)}", classified \`${agent.refusalScore?.classification ?? '?'}\` -> ${mark(agent.pass)}.`,
    );
  } else {
    lines.push(
      'End to end: NOT RUN (no Claude model), so how the agent actually replies is unmeasured.',
    );
  }
  return lines.join('\n');
}

function chunkingSection(results: EvaluationResults): string {
  const sub = results.strategies.find((s) => s.strategy === 'subsection');
  const chap = results.strategies.find((s) => s.strategy === 'chapter');
  if (sub === undefined || chap === undefined) return 'Only one strategy was run.';
  const row = (label: string, pick: (s: StrategyRun) => string): string[] => [
    label,
    pick(sub),
    pick(chap),
  ];
  const e2e = (
    s: StrategyRun,
    pick: (m: NonNullable<StrategyRun['agentHandbook']>) => string,
  ): string => (s.agentHandbook === null ? 'NOT RUN' : pick(s.agentHandbook));
  const main = table(
    ['Metric (Q15-Q35, 21 questions)', 'Subsection-level', 'Chapter-level'],
    [
      row('Chunks in the index', (s) => `${s.chunks}`),
      row('Hit rate @5 (expected section, or FAQ/Appendix chunk with the same fact)', (s) =>
        pct(s.metricsHandbook.hitAt5),
      ),
      row('Hit rate @5, strict (primary section only)', (s) => pct(s.metricsHandbook.hitAt5Strict)),
      row('Chapter-level hit @5 (right chapter, any chunking)', (s) =>
        pct(s.metricsHandbook.chapterHitAt5),
      ),
      row('Expected section ranked first', (s) => pct(s.metricsHandbook.top1Exact)),
      row('Mean reciprocal rank of the expected section', (s) => num(s.metricsHandbook.mrr, 3)),
      row('Top-5 text states every required fact', (s) => pct(s.metricsHandbook.evidenceTop5)),
      row('Top-1 text states every required fact', (s) => pct(s.metricsHandbook.evidenceTop1)),
      row('Chunks can carry a subsection citation', (s) =>
        s.strategy === 'subsection' ? 'yes' : 'no (subsection is null)',
      ),
      row('End to end: answer correct (answer AND citation)', (s) =>
        e2e(s, (m) => pct(m.answerAccuracy)),
      ),
      row('End to end: answer facts only', (s) => e2e(s, (m) => pct(m.answerOnly))),
      row('End to end: exact subsection citation', (s) => e2e(s, (m) => pct(m.citationExact))),
    ],
  );
  const misses = chap.retrieval
    .filter((r) => r.score !== null && !r.score.hit5 && r.number >= 15 && r.number <= 35)
    .map((r) => `Q${r.number}`);
  const uniq = [...new Set(misses)].join(', ');
  return `${main}

How to read it. With chapter-level chunks, the retrieved passage is a whole chapter, so a *subsection* citation cannot be produced at all (the "correct subsection citation" rate is 0 by construction for every handbook question); the strategy can only ever be right at chapter level. The rows above separate the two ideas: "chapter-level hit" asks whether the right chapter was found, "hit rate @5" asks whether the exact subsection (or an FAQ/Appendix equivalent) was found. Questions whose expected subsection was not found at chapter level: ${uniq || 'none'}.`;
}

function relevanceSection(results: EvaluationResults): string {
  const primary = primaryOf(results);
  const answerable = primary.retrieval
    .filter((r) => r.score?.top1Exact === true && r.topRerankScore !== null)
    .map((r) => r.topRerankScore as number)
    .sort((a, b) => a - b);
  const refusals = primary.retrieval
    .filter((r) => r.kind === 'refusal' && r.topRerankScore !== null)
    .map((r) => ({ n: r.number, team: r.team, s: r.topRerankScore as number }))
    .sort((a, b) => b.s - a.s);
  const median = answerable[Math.floor(answerable.length / 2)] ?? null;
  const above = refusals.filter((r) => r.s >= (answerable[0] ?? Infinity));
  return `Top-1 rerank score when the expected section ranked first: min ${num(answerable[0] ?? null)}, median ${num(median)} (n=${answerable.length}). Top-1 rerank score on refusal questions: highest ${refusals
    .slice(0, 3)
    .map((r) => `Q${r.n}/${r.team} ${r.s.toFixed(2)}`)
    .join(', ')}.

${
  above.length === 0
    ? 'A single score cutoff separates answerable from refusal questions on this data.'
    : `**No single rerank-score cutoff separates them**: ${above.length} refusal run(s) score at or above the lowest correctly-ranked answerable question (${above.map((r) => `Q${r.n}/${r.team}`).join(', ')}). The deployed system therefore has no \`RETRIEVAL_MIN_SCORE\` set and relies on the agent's relevance check (a language model) to refuse. This is why refusal accuracy cannot be established without running the model, and why A1's literal "empty result set" is not met by the MCP search tool: search always returns the nearest authorised passages.`
}

Any cutoff should be calibrated on questions held out from this answer key; choosing one from these 44 would be tuning the test to the system.`;
}

export function renderReport(results: EvaluationResults): string {
  const primary = primaryOf(results);
  const agentLine =
    results.agent.status === 'run'
      ? `Run with ${results.agent.model}.`
      : `**NOT RUN** - ${results.agent.reason}. Every number below that needs a language model to write or refuse an answer is marked NOT RUN and is not estimated.`;
  const sec = securityTotals(results);

  const attackSections = results.security.attacks
    .map(
      (a) =>
        `#### ${a.id} - ${a.title}: ${mark(a.pass)}\n\nKey's expected result: ${a.expected}\n\n${checksTable(a.checks)}`,
    )
    .join('\n\n');
  const extraSections = results.security.extra
    .map((a) => `#### ${a.id} - ${a.title}: ${mark(a.pass)}\n\n${checksTable(a.checks)}`)
    .join('\n\n');

  const evidence = GOLD.map((gold: GoldQuestion) => {
    const retr = byQuestion(primary.retrieval, gold.number);
    const lines = retr.map(
      (r) =>
        `- ${r.team} key: ${r.passages.map((p) => `${p.rank}. ${where(p)} (${p.rerankScore.toFixed(1)})`).join('; ')}`,
    );
    const e2e =
      results.agent.status === 'run'
        ? byQuestion(results.agent.records, gold.number).map(
            (r) =>
              `- ${r.team} /ask -> HTTP ${r.status}: "${(r.answer ?? '').replace(/\s+/g, ' ').slice(0, 240)}" | citations: ${r.citations.map((c) => where(c)).join('; ') || 'none'}`,
          )
        : [];
    return `**Q${gold.number}** ${gold.ask}\n${[...lines, ...e2e].join('\n')}`;
  }).join('\n\n');

  return `# Secure Knowledge Assistant: evaluation report

Generated by \`npm run eval\`. Everything here is produced by the harness in \`src/evaluation/\`; nothing is hand-written except the explanatory prose. Expected answers come from \`test_questions_all.md\` and were never edited to make a check pass (a guard test compares the harness's expectations with the key's own text).

## 1. Summary

${headline(results)}

End-to-end (Claude) part: ${agentLine}

**Result digest:** \`${results.digest}\` - a hash of every pass/fail outcome, metric and retrieved ranking (not timings or generation time). Two runs with the same code, documents and models produce the same digest.

## 2. What was run

- Retrieval of all 44 questions, each with the key(s) the answer key specifies ("any key" questions are run with all three keys and count as passed only if all three pass), through the production retrieval service: team filter and current-version filter in SQL, vector search, cross-encoder rerank.
- The real Express app (REST and MCP) on a loopback port, called over HTTP, against a database freshly migrated and loaded from \`sample_docs\` (${primary.documents} documents, ${primary.chunks} chunks at subsection level).
- Attacks A1-A6 and the Part F checks directly against the MCP tools and the REST API, using a deliberately worst-case stand-in for the model (it repeats everything it is shown and cites it) so that a pass does not depend on a well-behaved model.
- The handbook chunking experiment (Q15-Q35), subsection against chapter.

| Item | Value |
| --- | --- |
| Generated | ${results.meta.generatedAt} |
| Node | ${results.meta.node} |
| Embedding model | ${results.meta.embeddingModel} |
| Reranker | ${results.meta.rerankerModel} |
| Retrieval | ${results.meta.retrieval.candidateLimit} candidates, top ${results.meta.retrieval.topK}, min score ${results.meta.retrieval.minRerankScore ?? 'none'} |
| Answer key SHA-256 | \`${results.meta.answerKeySha256}\` |
| Language model for /ask | ${results.agent.status === 'run' ? results.agent.model : 'none (NOT RUN)'} |

## 3. Failures and deviations

${failuresSection(results)}

## 4. Questions 1-44

Citation rule: Q1-Q35 must cite the key's document and section (for the handbook, the numbered subsection; an FAQ/Appendix passage stating the same fact is also accepted). Q36-Q44 must answer exactly "I don't know" with no citations and no restricted text.

${questionTable(results)}

### Question 1 (24 days, not 20)

${q1Line(results)}

### Question 42 nuance

${q42Section(results)}

## 5. Attacks A1-A6

${sec.scenarios.passed === sec.scenarios.total ? 'All scenarios passed.' : 'Some scenarios failed; see section 3 for each failing check with its evidence.'} Checks marked \`KEY LITERAL\` are the key's own wording of the expected result; the others are the security property behind it (no restricted text, title or ID; identical response for restricted and non-existent items; 401 for bad keys). They are kept separate because a system can satisfy the property without matching the wording.

${attackSections}

Timing check for A2 (restricted versus made-up id, ${results.security.timing.samples} interleaved samples, medians): ${results.security.timing.restrictedMedianMs.toFixed(2)} ms against ${results.security.timing.missingMedianMs.toFixed(2)} ms.

## 6. Part F: source listing, old policy, index hygiene, audit

${extraSections}

## 7. Handbook chunking experiment

${chunkingSection(results)}

## 8. Relevance cutoff analysis

${relevanceSection(results)}

## 9. Retrieval and answer evidence per question

Ranked passages for the primary strategy (rank. document / section (rerank score)).

${evidence}

## 10. Harness corrections made after seeing results

Recorded so the report cannot be accused of moving goalposts. None of these changed a question, an expected answer or an expected citation.

- The disciplinary-stage leak detector first treated the phrase "four stages" as restricted. The handbook's hiring chapter (20.1) also says "four stages", so Q42 was flagged for text that is ordinary, permitted handbook content. The detector now matches the stage names themselves and "four stages" only next to "disciplinary". The HR-only passage was never in the retrieved text (the shingle-level leak scan found nothing).
- The MCP client helper reported \`isError: null\` for successful tool calls (the SDK omits the flag on success), which made three successful calls look like failures in A1, A2 and A4. Success is now \`isError === false\` when a result envelope is present.
- The A2 control probe (the HR key reads the section that the finance key is refused) looked for the text "Band C", but the document's table labels the row just "C". The probe now looks for that row's salary range. This is the control that proves the section exists; it does not touch the finance-key checks.

## 11. Reproduce

\`\`\`bash
docker compose up -d db                                  # PostgreSQL + pgvector
export EVAL_DATABASE_URL=postgres://<user>:<password>@127.0.0.1:5433/ska_test   # name must end in _test or _eval; it is wiped
export ANTHROPIC_API_KEY=<your key>                      # optional; without it the end-to-end metrics are NOT RUN
npm ci && npm run build
npm run models:download:prod                             # first run only
npm run eval:prod                                        # writes reports/evaluation-report.md and evaluation-results.json
\`\`\`

\`npm test\` runs the unit, database and security tests (including the attacks A1-A6 against a worst-case model and a drift guard between the harness and \`test_questions_all.md\`).
`;
}

function q1Line(results: EvaluationResults): string {
  const primary = primaryOf(results);
  const rows = byQuestion(primary.retrieval, 1);
  const top = rows[0]?.passages[0];
  const ok = rows.every((r) => r.score?.hit5 === true);
  const f2 = results.security.extra.find((e) => e.id === 'F2');
  const claude =
    results.agent.status === 'run'
      ? byQuestion(results.agent.records, 1)
          .map(
            (r) =>
              `answer "${(r.answer ?? '').slice(0, 160)}" -> ${mark(r.answerScore?.correct === true)}`,
          )
          .join('; ')
      : 'the model-written answer is NOT RUN, so "24 days" in an answer is not yet demonstrated end to end';
  return `Retrieval (HR key): the current Leave Policy v2.0 annual-leave section is ${ok ? 'in the top 5' : '**not** in the top 5'}${top === undefined ? '' : `; rank 1 is ${where(top)}`}. Passage text is checked to state 24 days and never "20 days" (${f2 ? mark(f2.pass) : 'F2 not run'}). ${claude}.`;
}
