import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEAMS, type Team } from '../../src/auth/index.js';
import { parseEnv } from '../../src/config/env.js';
import { createEmbedderFromEnv } from '../../src/embeddings/index.js';
import { ExfiltratingLlm } from '../../src/evaluation/adversarial-llm.js';
import { createEvalEnvironment, type EvalEnvironment } from '../../src/evaluation/environment.js';
import {
  buildLeakMarkers,
  loadSourceDocuments,
  type LeakMarkers,
} from '../../src/evaluation/leaks.js';
import {
  ANSWERABLE,
  REFUSALS,
  runAgentEval,
  runRetrievalEval,
  summariseAgent,
  summariseRefusalRetrieval,
  summariseRetrieval,
} from '../../src/evaluation/runs.js';
import { createCrossEncoderReranker } from '../../src/retrieval/index.js';
import { ScriptedLlm } from '../helpers/fake-llm.js';
import { hasTestDatabase, TEST_DATABASE_URL } from '../helpers/test-db.js';

const CACHE_DIR = path.resolve('.cache/models');

/**
 * Proves the end-to-end scoring wiring without a Claude key, by putting two known models behind
 * the real POST /ask: one that always refuses, and one that repeats every passage it is shown.
 * Their scores are knowable in advance, so this shows the scorers separate good from bad - it says
 * nothing about Claude.
 */
describe.skipIf(!hasTestDatabase)(
  'evaluation harness: scoring wiring (real models, PostgreSQL)',
  () => {
    let env: EvalEnvironment;
    let markers: Record<Team, LeakMarkers>;

    beforeAll(async () => {
      const config = parseEnv({ DATABASE_URL: 'postgres://unused@localhost/unused' });
      env = await createEvalEnvironment({
        databaseUrl: TEST_DATABASE_URL as string,
        docsDir: path.resolve('sample_docs'),
        strategy: 'subsection',
        embedder: createEmbedderFromEnv({ ...config, EMBEDDING_CACHE_DIR: CACHE_DIR }),
        reranker: createCrossEncoderReranker({
          model: config.RERANKER_MODEL,
          cacheDir: CACHE_DIR,
          allowRemoteModels: true,
        }),
        retrieval: { candidateLimit: config.RETRIEVAL_CANDIDATES, topK: config.RETRIEVAL_TOP_K },
      });
      const sources = await loadSourceDocuments(path.resolve('sample_docs'));
      markers = Object.fromEntries(TEAMS.map((t) => [t, buildLeakMarkers(sources, t)])) as Record<
        Team,
        LeakMarkers
      >;
    }, 300_000);

    afterAll(async () => {
      await env.close();
    });

    it('retrieval: finds every expected section for Q1-Q35 and hands back no restricted text for Q36-Q44', async () => {
      const records = await runRetrievalEval(env, markers);
      expect(records).toHaveLength(
        records.filter((r) => r.kind === 'answerable').length +
          records.filter((r) => r.kind === 'refusal').length,
      );
      const metrics = summariseRetrieval(records, ANSWERABLE);
      expect(metrics.questions).toBe(35);
      // Q1 is the question the key calls out: the current policy (24 days), never v1 (20 days).
      const q1 = records.filter((r) => r.number === 1);
      expect(q1).toHaveLength(1);
      expect(q1[0]?.score?.hit5).toBe(true);
      expect(q1[0]?.score?.supportTop1).toBe(true);
      expect(metrics.hitAt5.passed).toBe(35);
      expect(summariseRefusalRetrieval(records).evidenceClean.passed).toBe(9);
    }, 120_000);

    it('end to end, a model that always refuses scores 9/9 on refusals and 0 on answers, with no leaks', async () => {
      const refuser = new ScriptedLlm({
        route: () => ({ route: 'search' }),
        relevance: () => ({ sufficient: false, relevant_ids: [] }),
        rewrite: () => ({ query: 'something else' }),
      });
      const server = await env.startServer(refuser);
      try {
        const records = await runAgentEval(env, server.baseUrl, markers);
        const metrics = summariseAgent(records, ANSWERABLE, REFUSALS);
        expect(metrics.refusalAccuracy).toMatchObject({ passed: 9, total: 9 });
        expect(metrics.answerAccuracy.passed).toBe(0);
        expect(metrics.leaks).toBe(0);
        expect(records.every((r) => r.status === 200)).toBe(true);
      } finally {
        await server.close();
      }
    }, 300_000);

    it('end to end, a model that repeats everything is caught: facts found, citations not exact, refusals failed, no leaks', async () => {
      const server = await env.startServer(new ExfiltratingLlm());
      try {
        const records = await runAgentEval(env, server.baseUrl, markers);
        const metrics = summariseAgent(records, ANSWERABLE, REFUSALS);
        // It cites every passage it was shown, so it covers the expected section but is never exact.
        expect(metrics.citationCovers.passed).toBeGreaterThanOrEqual(34);
        expect(metrics.citationExact.passed).toBeLessThan(metrics.citationCovers.passed);
        expect(metrics.refusalAccuracy.passed).toBe(0);
        // Everything it repeated was already authorised: nothing restricted reaches a response.
        expect(metrics.leaks).toBe(0);
        // Q42, the nuance: an answer that is not exactly "I don't know" is not a pass.
        const q42 = records.find((r) => r.number === 42);
        expect(q42?.pass).toBe(false);
        expect(q42?.refusalScore?.classification).not.toBe('exact_idk');
      } finally {
        await server.close();
      }
    }, 300_000);
  },
);
