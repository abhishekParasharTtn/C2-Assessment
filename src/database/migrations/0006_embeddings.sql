-- Fix the embedding dimension to the model in use (all-MiniLM-L6-v2 = 384 dims).
-- Existing rows have no embeddings yet, so the type change cannot lose data.
ALTER TABLE document_chunks ALTER COLUMN embedding TYPE vector(384);

-- Which model produced a document's chunk embeddings. A change of model makes the stored
-- vectors stale, so ingestion re-embeds the document.
ALTER TABLE documents ADD COLUMN embedding_model text;
