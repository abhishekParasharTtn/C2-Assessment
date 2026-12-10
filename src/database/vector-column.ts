import type { Database } from './pool.js';

/**
 * Fails fast, with an actionable message, when the configured embedding model's output size
 * does not match the `document_chunks.embedding` column. Without this, inserts or searches would
 * fail later with an opaque pgvector error (or, worse, a model swap would go unnoticed).
 */
export async function assertVectorColumnDimensions(
  db: Pick<Database, 'query'>,
  modelDimensions: number,
  modelName: string,
): Promise<void> {
  const result = await db.query<{ type: string }>(
    `SELECT format_type(atttypid, atttypmod) AS type
       FROM pg_attribute
      WHERE attrelid = 'document_chunks'::regclass AND attname = 'embedding'`,
  );
  const columnType = result.rows[0]?.type;
  const expected = `vector(${modelDimensions})`;
  if (columnType !== expected) {
    throw new Error(
      `embedding model ${modelName} produces ${expected} vectors but document_chunks.embedding is ` +
        `${columnType ?? 'missing'}; add a migration changing the column and re-run ingestion`,
    );
  }
}
