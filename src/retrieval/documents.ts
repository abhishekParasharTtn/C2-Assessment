import { allowedDocumentTeams, assertAccessible, type AuthContext } from '../auth/authorization.js';
import type { Database } from '../database/pool.js';
import { GENERIC_NOT_FOUND_MESSAGE } from './not-found.js';

export interface DocumentSection {
  docId: string;
  title: string;
  version: string;
  date: string;
  sectionId: string;
  heading: string;
  parentHeading: string | null;
  content: string;
}

export type SectionLookupResult =
  { status: 'found'; section: DocumentSection } | { status: 'not_found'; message: string };

/** A single frozen value: restricted, missing and malformed lookups all return this object. */
const NOT_FOUND: SectionLookupResult = Object.freeze({
  status: 'not_found',
  message: GENERIC_NOT_FOUND_MESSAGE,
});

const MAX_IDENTIFIER_LENGTH = 200;

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

interface SectionRow {
  team: string;
  doc_id: string;
  title: string;
  version: string;
  doc_date: string;
  section_id: string;
  heading: string;
  parent_heading: string | null;
  content: string;
}

/**
 * Looks up one section of one current document on behalf of `auth`.
 *
 * Access control is part of the query itself (`d.team = ANY(allowed)`), so a restricted
 * document and a nonexistent one both produce an empty result from the same statement, the
 * same plan and the same code path afterwards: the response (and, to within noise, the
 * timing) cannot distinguish them. Only current document versions are searchable.
 */
export async function lookupSection(
  db: Pick<Database, 'query'>,
  auth: AuthContext,
  docId: unknown,
  sectionId: unknown,
): Promise<SectionLookupResult> {
  // Malformed input gets the same generic reply as anything else that is not found. The query
  // still runs (with an empty identifier, which matches nothing) so every call has one shape.
  const safeDocId = isIdentifier(docId) ? docId : '';
  const safeSectionId = isIdentifier(sectionId) ? sectionId : '';
  const result = await db.query<SectionRow>(
    `SELECT d.team, d.doc_id, d.title, d.version, d.doc_date::text AS doc_date,
            c.section_id, c.heading, c.parent_heading, c.content
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
      WHERE d.doc_id = $1
        AND c.section_id = $2
        AND d.is_current
        AND d.team = ANY($3::text[])`,
    [safeDocId, safeSectionId, [...allowedDocumentTeams(auth)]],
  );

  const row = result.rows[0];
  if (!row) return NOT_FOUND;

  assertAccessible(auth, [row]); // fail closed if the SQL filter were ever bypassed
  return {
    status: 'found',
    section: {
      docId: row.doc_id,
      title: row.title,
      version: row.version,
      date: row.doc_date,
      sectionId: row.section_id,
      heading: row.heading,
      parentHeading: row.parent_heading,
      content: row.content,
    },
  };
}
