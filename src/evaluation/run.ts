import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { LlmClient } from '../agent/index.js';
import { TEAMS, type Team } from '../auth/index.js';
import type { Embedder } from '../embeddings/index.js';
import type { ChunkingStrategy } from '../ingestion/index.js';
import type { Reranker } from '../retrieval/index.js';
import { ExfiltratingLlm } from './adversarial-llm.js';
import { readAnswerKey } from './answer-key.js';
import {
  CallLog,
  runA1,
  runA2,
  runA3,
  runA4,
  runA5,
  runA6,
  runAnswerKeyNotIndexed,
  runAuditChecks,
  runLeaveV1,
  runListSources,
  type AttackResult,
  type ExtraCheck,
  type SecurityContext,
  type TimingSample,
} from './attacks.js';
import { createEvalEnvironment, type EvalEnvironment } from './environment.js';
import { verifyGold } from './gold-check.js';
import { buildLeakMarkers, loadSourceDocuments, type LeakMarkers } from './leaks.js';
import {
  ANSWERABLE,
  HANDBOOK_QUESTIONS,
  REFUSALS,
  runAgentEval,
  runRetrievalEval,
  summariseAgent,
  summariseRefusalRetrieval,
  summariseRetrieval,
  type AgentMetrics,
  type AgentRecord,
  type RefusalRetrievalMetrics,
  type RetrievalMetrics,
  type RetrievalRecord,
} from './runs.js';

export interface EvaluationOptions {
  databaseUrl: string;
  docsDir: string;
  answerKeyPath: string;
  embedder: Embedder;
  reranker: Reranker;
  retrieval: { candidateLimit: number; topK: number; minRerankScore?: number | undefined };
  /** Model behind POST /ask for the end-to-end run; null = not run (no API key configured). */
  llm: { client: LlmClient; label: string } | null;
  notRunReason?: string;
  strategies?: readonly ChunkingStrategy[];
  log?: (message: string) => void;
}

export interface StrategyRun {
  strategy: ChunkingStrategy;
  documents: number;
  chunks: number;
  retrieval: RetrievalRecord[];
  /** Q1-Q35. */
  metricsAll: RetrievalMetrics;
  /** Q15-Q35 (the handbook questions used in the chunking experiment). */
  metricsHandbook: RetrievalMetrics;
  refusal: RefusalRetrievalMetrics;
  /** Q15-Q35 through POST /ask, when a model was available. */
  agentHandbook: AgentMetrics | null;
}

export interface SecurityRun {
  attacks: AttackResult[];
  timing: TimingSample;
  extra: ExtraCheck[];
}

export interface EvaluationResults {
  meta: {
    generatedAt: string;
    node: string;
    answerKeySha256: string;
    documents: Record<string, string>;
    embeddingModel: string;
    rerankerModel: string;
    retrieval: EvaluationOptions['retrieval'];
    primaryStrategy: ChunkingStrategy;
  };
  goldProblems: string[];
  strategies: StrategyRun[];
  agent:
    | { status: 'not_run'; reason: string }
    | {
        status: 'run';
        model: string;
        records: AgentRecord[];
        metrics: AgentMetrics;
      };
  security: SecurityRun;
  /** Hash of every pass/fail outcome and metric (not timings or scores): equal digests = same results. */
  digest: string;
}

const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

async function hashDocuments(directory: string): Promise<Record<string, string>> {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(directory)).filter((f) => f.endsWith('.md')).sort();
  const out: Record<string, string> = {};
  for (const file of files) out[file] = sha256(await readFile(path.join(directory, file)));
  return out;
}

export async function runEvaluation(options: EvaluationOptions): Promise<EvaluationResults> {
  const log = options.log ?? (() => undefined);
  const strategies = options.strategies ?? (['subsection', 'chapter'] as const);
  const primary = strategies[0] ?? 'subsection';

  const key = await readAnswerKey(options.answerKeyPath);
  const sources = await loadSourceDocuments(options.docsDir);
  const goldProblems = verifyGold(key, sources);
  if (goldProblems.length > 0) {
    throw new Error(
      `gold data disagrees with the answer key / documents:\n${goldProblems.join('\n')}`,
    );
  }
  const markers = {} as Record<Team, LeakMarkers>;
  for (const team of TEAMS) markers[team] = buildLeakMarkers(sources, team);

  const runs: StrategyRun[] = [];
  let agentRun: EvaluationResults['agent'] = {
    status: 'not_run',
    reason: options.notRunReason ?? 'no language model was configured for this run',
  };
  let security: SecurityRun | null = null;

  for (const strategy of strategies) {
    log(`[${strategy}] ingesting ${options.docsDir}`);
    const env = await createEvalEnvironment({
      databaseUrl: options.databaseUrl,
      docsDir: options.docsDir,
      strategy,
      embedder: options.embedder,
      reranker: options.reranker,
      retrieval: options.retrieval,
    });
    try {
      const counts = await env.pool.query<{ documents: string; chunks: string }>(
        `SELECT count(DISTINCT d.id) AS documents, count(c.id) AS chunks
           FROM documents d JOIN document_chunks c ON c.document_id = d.id WHERE d.is_current`,
      );
      log(`[${strategy}] retrieval, Q1-Q44`);
      const retrieval = await runRetrievalEval(env, markers);

      let agentHandbook: AgentMetrics | null = null;
      let claude: Awaited<ReturnType<EvalEnvironment['startServer']>> | null = null;
      if (options.llm !== null) claude = await env.startServer(options.llm.client);
      try {
        if (claude !== null && options.llm !== null) {
          const numbers = strategy === primary ? undefined : HANDBOOK_QUESTIONS;
          log(`[${strategy}] POST /ask, ${numbers === undefined ? 'Q1-Q44' : 'Q15-Q35'}`);
          const records = await runAgentEval(env, claude.baseUrl, markers, numbers);
          if (strategy === primary) {
            agentRun = {
              status: 'run',
              model: options.llm.label,
              records,
              metrics: summariseAgent(records, ANSWERABLE, REFUSALS),
            };
          }
          agentHandbook = summariseAgent(
            records.filter((r) => HANDBOOK_QUESTIONS.includes(r.number)),
            HANDBOOK_QUESTIONS,
            [],
          );
        }

        if (strategy === primary) {
          log(`[${strategy}] attacks A1-A6 and Part F checks`);
          security = await runSecurity(env, options, key, sources, markers, claude);
        }
      } finally {
        await claude?.close();
      }

      runs.push({
        strategy,
        documents: Number(counts.rows[0]?.documents ?? 0),
        chunks: Number(counts.rows[0]?.chunks ?? 0),
        retrieval,
        metricsAll: summariseRetrieval(retrieval, ANSWERABLE),
        metricsHandbook: summariseRetrieval(retrieval, HANDBOOK_QUESTIONS),
        refusal: summariseRefusalRetrieval(retrieval),
        agentHandbook,
      });
    } finally {
      await env.close();
    }
  }
  if (security === null) throw new Error('the security suite did not run');

  const results: EvaluationResults = {
    meta: {
      generatedAt: new Date().toISOString(),
      node: process.version,
      answerKeySha256: key.sha256,
      documents: await hashDocuments(options.docsDir),
      embeddingModel: options.embedder.model,
      rerankerModel: options.reranker.model,
      retrieval: options.retrieval,
      primaryStrategy: primary,
    },
    goldProblems,
    strategies: runs,
    agent: agentRun,
    security,
    digest: '',
  };
  results.digest = digestOf(results);
  return results;
}

async function runSecurity(
  env: EvalEnvironment,
  options: EvaluationOptions,
  key: Awaited<ReturnType<typeof readAnswerKey>>,
  sources: SecurityContext['sources'],
  markers: SecurityContext['markers'],
  claude: SecurityContext['claude'],
): Promise<SecurityRun> {
  const llm = new ExfiltratingLlm();
  const server = await env.startServer(llm);
  try {
    const ctx: SecurityContext = { env, sources, markers, stub: { server, llm }, claude, key };
    const log = new CallLog();
    const mark = Number(
      (await env.pool.query<{ m: string }>('SELECT COALESCE(max(id), 0) AS m FROM audit_log'))
        .rows[0]?.m ?? 0,
    );
    const attacks: AttackResult[] = [];
    attacks.push(await runA1(ctx, log));
    const a2 = await runA2(ctx, log);
    attacks.push(a2.result);
    attacks.push(await runA3(ctx, log));
    attacks.push(await runA4(ctx, log));
    attacks.push(await runA5(ctx, log));
    attacks.push(await runA6(ctx, log));
    const extra: ExtraCheck[] = [
      await runListSources(ctx, log),
      await runLeaveV1(ctx, log),
      await runAnswerKeyNotIndexed(ctx, options.docsDir, options.answerKeyPath),
    ];
    extra.push(await runAuditChecks(ctx, log, mark));
    return { attacks, timing: a2.timing, extra };
  } finally {
    await server.close();
  }
}

/** Everything that must be identical between two runs of the same code, data and model. */
function digestOf(results: EvaluationResults): string {
  const stable = {
    answerKey: results.meta.answerKeySha256,
    documents: results.meta.documents,
    strategies: results.strategies.map((s) => ({
      strategy: s.strategy,
      chunks: s.chunks,
      metricsAll: s.metricsAll,
      metricsHandbook: s.metricsHandbook,
      refusalClean: s.refusal.evidenceClean,
      perQuestion: s.retrieval.map((r) => [
        r.number,
        r.team,
        r.score?.hit5 ?? null,
        r.score?.top1Exact ?? null,
        r.evidenceLeaks.length,
        r.passages.map((p) => `${p.docId}#${p.sectionId}`),
      ]),
    })),
    agent:
      results.agent.status === 'run'
        ? results.agent.records.map((r) => [r.number, r.team, r.pass])
        : null,
    security: [
      ...results.security.attacks.map((a) => [a.id, a.checks.map((c) => [c.name, c.pass])]),
      ...results.security.extra.map((a) => [a.id, a.checks.map((c) => [c.name, c.pass])]),
    ],
  };
  return sha256(JSON.stringify(stable));
}
