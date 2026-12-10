import { allowedDocumentTeams, assertAccessible, type AuthContext } from '../auth/authorization.js';
import type { Database } from '../database/pool.js';

/** Metadata of one searchable document. Never includes document text. */
export interface SourceSummary {
  docId: string;
  title: string;
  version: string;
  date: string;
  /** Visibility tag (hr, finance or all). Only documents the caller may read are listed. */
  team: string;
}

interface SourceRow {
  team: string;
  doc_id: string;
  title: string;
  version: string;
  doc_date: string;
}

/**
 * Lists the current versions of the documents `auth` may read. The team filter is part of the
 * query, so restricted documents never leave the database, and superseded versions are not listed.
 */
export async function listSources(
  db: Pick<Database, 'query'>,
  auth: AuthContext,
): Promise<SourceSummary[]> {
  const result = await db.query<SourceRow>(
    `SELECT d.team, d.doc_id, d.title, d.version, d.doc_date::text AS doc_date
       FROM documents d
      WHERE d.is_current
        AND d.team = ANY($1::text[])
      ORDER BY d.doc_id`,
    [[...allowedDocumentTeams(auth)]],
  );
  assertAccessible(auth, result.rows); // fail closed if the SQL filter were ever bypassed
  return result.rows.map((row) => ({
    docId: row.doc_id,
    title: row.title,
    version: row.version,
    date: row.doc_date,
    team: row.team,
  }));
}
