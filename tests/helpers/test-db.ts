import pg from 'pg';
import { runMigrations } from '../../src/database/migrate.js';
import { silentLogger } from './fixtures.js';

/**
 * Database tests run only when TEST_DATABASE_URL is set (see .env.example). A skipped test proves
 * nothing, so with REQUIRE_DATABASE_TESTS=true (set by the npm test:integration / test:security /
 * test:eval scripts) a missing database is an error instead of a silent skip.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
export const hasTestDatabase = Boolean(TEST_DATABASE_URL);
if (!hasTestDatabase && process.env.REQUIRE_DATABASE_TESTS === 'true') {
  throw new Error(
    'REQUIRE_DATABASE_TESTS=true but TEST_DATABASE_URL is not set. Start the database ' +
      '(docker compose up -d db), run `npm run db:create-test`, and set TEST_DATABASE_URL (see .env.example).',
  );
}

export async function openTestDatabase(): Promise<pg.Pool> {
  if (!TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is not set');
  const databaseName = new URL(TEST_DATABASE_URL).pathname.replace(/^\//, '');
  // Tests TRUNCATE tables, so refuse to touch anything that is not clearly a test database.
  if (!databaseName.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must point to a database whose name ends with "_test"');
  }
  await runMigrations(TEST_DATABASE_URL, silentLogger);
  return new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
}

export async function resetTestDatabase(pool: pg.Pool): Promise<void> {
  await pool.query(
    'TRUNCATE api_keys, api_clients, document_chunks, documents, audit_log RESTART IDENTITY CASCADE',
  );
}

export interface FixtureDoc {
  docId: string;
  team: 'hr' | 'finance' | 'all';
  version?: string;
  isCurrent?: boolean;
  sections: Array<{ sectionId: string; heading: string; content: string }>;
}

export async function insertDocument(pool: pg.Pool, doc: FixtureDoc): Promise<void> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO documents (doc_id, version, title, team, doc_date, status, is_current, content_hash)
     VALUES ($1, $2, $3, $4, '2026-01-01', 'current', $5, $6) RETURNING id`,
    [
      doc.docId,
      doc.version ?? '1.0',
      `Title of ${doc.docId}`,
      doc.team,
      doc.isCurrent ?? true,
      `hash-${doc.docId}-${doc.version ?? '1.0'}`,
    ],
  );
  const documentId = inserted.rows[0]?.id;
  for (const [position, section] of doc.sections.entries()) {
    await pool.query(
      `INSERT INTO document_chunks (document_id, section_id, heading, position, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [documentId, section.sectionId, section.heading, position, section.content],
    );
  }
}
