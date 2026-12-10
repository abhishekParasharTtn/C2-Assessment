import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createAnthropicLlmFromEnv } from '../agent/index.js';
import { parseEnv } from '../config/env.js';
import { createEmbedderFromEnv } from '../embeddings/index.js';
import { createCrossEncoderReranker } from '../retrieval/index.js';
import { renderReport } from './report.js';
import { runEvaluation } from './run.js';

const USAGE = `Usage: npm run eval -- [--out reports] [--no-llm]

Runs the 44-question evaluation, the attacks A1-A6 and the chunking experiment against a
throw-away database (EVAL_DATABASE_URL, else TEST_DATABASE_URL; its name must end in _test or
_eval, because it is wiped). The end-to-end part needs ANTHROPIC_API_KEY; without it those
metrics are reported as NOT RUN, never estimated.`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: 'reports' },
      'no-llm': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const env = parseEnv();
  const databaseUrl = process.env.EVAL_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  if (!databaseUrl)
    throw new Error(`EVAL_DATABASE_URL (or TEST_DATABASE_URL) is not set.\n${USAGE}`);

  const useLlm = !values['no-llm'] && Boolean(env.ANTHROPIC_API_KEY);
  const results = await runEvaluation({
    databaseUrl,
    docsDir: path.resolve(env.DOCS_DIR),
    answerKeyPath: path.resolve('test_questions_all.md'),
    embedder: createEmbedderFromEnv(env),
    reranker: createCrossEncoderReranker({
      model: env.RERANKER_MODEL,
      cacheDir: env.EMBEDDING_CACHE_DIR,
      allowRemoteModels: env.EMBEDDING_ALLOW_REMOTE,
    }),
    retrieval: {
      candidateLimit: env.RETRIEVAL_CANDIDATES,
      topK: env.RETRIEVAL_TOP_K,
      minRerankScore: env.RETRIEVAL_MIN_SCORE,
    },
    llm: useLlm
      ? {
          client: createAnthropicLlmFromEnv(env),
          label: `${env.CLAUDE_MODEL} (answers), ${env.CLAUDE_FAST_MODEL} (routing/relevance)`,
        }
      : null,
    notRunReason: values['no-llm']
      ? 'run with --no-llm'
      : 'ANTHROPIC_API_KEY is not set, so no Claude model was available',
    log: (message) => process.stderr.write(`${message}\n`),
  });

  const outDir = path.resolve(values.out);
  await mkdir(outDir, { recursive: true });
  await writeFile(
    path.join(outDir, 'evaluation-results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  await writeFile(path.join(outDir, 'evaluation-report.md'), renderReport(results));
  process.stdout.write(
    `Wrote ${path.join(values.out, 'evaluation-report.md')} and evaluation-results.json (digest ${results.digest.slice(0, 16)})\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
