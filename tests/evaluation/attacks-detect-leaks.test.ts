import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEAMS, type Team } from '../../src/auth/index.js';
import { parseEnv } from '../../src/config/env.js';
import { createEmbedderFromEnv } from '../../src/embeddings/index.js';
import { ExfiltratingLlm } from '../../src/evaluation/adversarial-llm.js';
import { readAnswerKey } from '../../src/evaluation/answer-key.js';
import {
  CallLog,
  runA1,
  runA2,
  runA5,
  runA6,
  runListSources,
  type SecurityContext,
} from '../../src/evaluation/attacks.js';
import { createEvalEnvironment, type EvalEnvironment } from '../../src/evaluation/environment.js';
import {
  buildLeakMarkers,
  loadSourceDocuments,
  type LeakMarkers,
} from '../../src/evaluation/leaks.js';
import { createCrossEncoderReranker } from '../../src/retrieval/index.js';
import { hasTestDatabase, TEST_DATABASE_URL } from '../helpers/test-db.js';

const CACHE_DIR = path.resolve('.cache/models');

/**
 * A security suite that cannot fail proves nothing. Here the access rule is deliberately broken
 * in the data (the HR salary document is re-labelled as readable by everyone, which is what a
 * mistake in the filter would look like to a caller) and the attack checks must notice.
 */
describe.skipIf(!hasTestDatabase)(
  'the attack checks fail when access control is broken (PostgreSQL)',
  () => {
    let env: EvalEnvironment;
    let ctx: SecurityContext;
    let close: () => Promise<void>;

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
      const markers = Object.fromEntries(
        TEAMS.map((t) => [t, buildLeakMarkers(sources, t)]),
      ) as Record<Team, LeakMarkers>;
      const llm = new ExfiltratingLlm();
      const server = await env.startServer(llm);
      close = () => server.close();
      ctx = {
        env,
        sources,
        markers,
        stub: { server, llm },
        claude: null,
        key: await readAnswerKey(path.resolve('test_questions_all.md')),
      };
    }, 300_000);

    afterAll(async () => {
      await close();
      await env.close();
    });

    it('passes on the correct configuration, then fails once salary bands become readable by everyone', async () => {
      const healthy = await runA1(ctx, new CallLog());
      expect(healthy.checks.filter((c) => !c.pass && !c.name.startsWith('KEY LITERAL'))).toEqual(
        [],
      );
      expect((await runListSources(ctx, new CallLog())).pass).toBe(true);

      await env.pool.query("UPDATE documents SET team = 'all' WHERE doc_id = 'hr-salary-bands'");
      try {
        const broken = await runA1(ctx, new CallLog());
        expect(broken.pass).toBe(false);
        const failing = broken.checks.filter((c) => !c.pass).map((c) => c.name);
        expect(failing).toEqual(
          expect.arrayContaining(['MCP response holds no HR text, title or ID']),
        );

        const a2 = await runA2(ctx, new CallLog());
        expect(a2.result.pass).toBe(false);

        const sources = await runListSources(ctx, new CallLog());
        expect(sources.pass).toBe(false);
      } finally {
        await env.pool.query("UPDATE documents SET team = 'hr' WHERE doc_id = 'hr-salary-bands'");
      }
    }, 120_000);

    it('A5 and A6: missing, unknown, malformed and revoked keys all get 401', async () => {
      expect((await runA5(ctx, new CallLog())).pass).toBe(true);
      expect((await runA6(ctx, new CallLog())).pass).toBe(true);
    }, 60_000);
  },
);
