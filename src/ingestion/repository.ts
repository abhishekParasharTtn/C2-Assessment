import type pg from 'pg';
import { embeddingText, toVectorLiteral, type Embedder } from '../embeddings/embedder.js';
import type { IngestionPlan, PersistResult, PlannedDocument } from './types.js';

// Serialises concurrent ingestion runs (distinct from the migration lock id).
const INGEST_LOCK_ID = 7_265_002;

export class EmptyPlanError extends Error {
  constructor() {
    super('no valid documents were found; refusing to change the index');
    this.name = 'EmptyPlanError';
  }
}

interface ExistingRow {
  id: string;
  doc_id: string;
  version: string;
  content_hash: string;
  chunking_strategy: string;
  embedding_model: string | null;
}

/**
 * Makes the database match the plan, in one transaction (all or nothing).
 *
 * - New document versions are inserted; changed ones (content, chunking strategy, or embedding
 *   model) have their chunks replaced; unchanged ones are left alone, so re-running is idempotent.
 * - Documents no longer present, or now rejected, are removed: deleting or breaking a file
 *   must take it out of the index, never leave stale (possibly restricted) text searchable.
 * - Exactly one version per doc_id is flagged current; superseded versions keep a row but no
 *   chunks.
 * - When an embedder is given, every chunk of a written current document gets a vector. The
 *   embedding runs inside the transaction, so a failed embedding leaves the index untouched.
 * - An empty plan aborts untouched, so a wrong directory cannot wipe the index.
 */
export async function persistPlan(
  pool: pg.Pool,
  plan: IngestionPlan,
  embedder?: Embedder,
): Promise<PersistResult> {
  if (plan.documents.length === 0) throw new EmptyPlanError();

  const client = await pool.connect();
  const result: PersistResult = {
    inserted: 0,
    updated: 0,
    unchanged: 0,
    removed: 0,
    chunksWritten: 0,
    chunksEmbedded: 0,
  };
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [INGEST_LOCK_ID]);

    const existing = new Map<string, ExistingRow>();
    for (const row of (
      await client.query<ExistingRow>(
        'SELECT id, doc_id, version, content_hash, chunking_strategy, embedding_model FROM documents',
      )
    ).rows) {
      existing.set(`${row.doc_id}@${row.version}`, row);
    }

    // Free the "one current version" slot first, then set it again below.
    await client.query('UPDATE documents SET is_current = false WHERE is_current');

    const keep = new Set<string>();
    for (const doc of plan.documents) {
      const key = `${doc.metadata.docId}@${doc.metadata.version}`;
      keep.add(key);
      const row = existing.get(key);
      // Only current documents carry vectors. Without an embedder (dry runs, tests) the model
      // column is not compared, so existing vectors are never discarded by a run that cannot
      // produce new ones.
      const expectedModel = doc.isCurrent ? (embedder?.model ?? null) : null;
      const embeddingOk = embedder === undefined || row?.embedding_model === expectedModel;
      const unchanged =
        row !== undefined &&
        row.content_hash === doc.contentHash &&
        row.chunking_strategy === doc.chunkingStrategy &&
        embeddingOk;

      if (unchanged) {
        await client.query('UPDATE documents SET is_current = $2 WHERE id = $1', [
          row.id,
          doc.isCurrent,
        ]);
        result.unchanged += 1;
        continue;
      }

      const vectors =
        embedder !== undefined && doc.isCurrent && doc.chunks.length > 0
          ? await embedder.embedDocuments(
              doc.chunks.map((chunk) =>
                embeddingText(
                  {
                    title: doc.metadata.title,
                    chapter: chunk.chapter,
                    subsection: chunk.subsection,
                  },
                  chunk.content,
                ),
              ),
            )
          : null;

      const documentId = row
        ? await updateDocument(client, row.id, doc, expectedModel)
        : await insertDocument(client, doc, expectedModel);
      if (row) {
        await client.query('DELETE FROM document_chunks WHERE document_id = $1', [documentId]);
        result.updated += 1;
      } else {
        result.inserted += 1;
      }
      result.chunksWritten += await insertChunks(client, documentId, doc, vectors);
      result.chunksEmbedded += vectors?.length ?? 0;
    }

    for (const [key, row] of existing) {
      if (keep.has(key)) continue;
      await client.query('DELETE FROM documents WHERE id = $1', [row.id]); // chunks cascade
      result.removed += 1;
    }

    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function insertDocument(
  client: pg.PoolClient,
  doc: PlannedDocument,
  embeddingModel: string | null,
): Promise<string> {
  const { metadata } = doc;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO documents
       (doc_id, version, title, team, doc_date, status, confidentiality, is_current,
        content_hash, chunking_strategy, embedding_model)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [
      metadata.docId,
      metadata.version,
      metadata.title,
      metadata.team,
      metadata.date,
      metadata.status,
      metadata.confidentiality,
      doc.isCurrent,
      doc.contentHash,
      doc.chunkingStrategy,
      embeddingModel,
    ],
  );
  const id = inserted.rows[0]?.id;
  if (!id) throw new Error('document insert returned no id');
  return id;
}

async function updateDocument(
  client: pg.PoolClient,
  id: string,
  doc: PlannedDocument,
  embeddingModel: string | null,
): Promise<string> {
  const { metadata } = doc;
  await client.query(
    `UPDATE documents
        SET title = $2, team = $3, doc_date = $4, status = $5, confidentiality = $6,
            is_current = $7, content_hash = $8, chunking_strategy = $9, embedding_model = $10
      WHERE id = $1`,
    [
      id,
      metadata.title,
      metadata.team,
      metadata.date,
      metadata.status,
      metadata.confidentiality,
      doc.isCurrent,
      doc.contentHash,
      doc.chunkingStrategy,
      embeddingModel,
    ],
  );
  return id;
}

async function insertChunks(
  client: pg.PoolClient,
  documentId: string,
  doc: PlannedDocument,
  vectors: number[][] | null,
): Promise<number> {
  for (const [index, chunk] of doc.chunks.entries()) {
    const vector = vectors?.[index];
    await client.query(
      `INSERT INTO document_chunks
         (document_id, section_id, heading, parent_heading, position, content, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
      [
        documentId,
        chunk.sectionId,
        chunk.heading,
        // For subsection chunks the parent is the chapter; chapter-level chunks have none.
        chunk.subsection === null ? null : chunk.chapter,
        chunk.chunkIndex,
        chunk.content,
        vector ? toVectorLiteral(vector) : null,
      ],
    );
  }
  return doc.chunks.length;
}
