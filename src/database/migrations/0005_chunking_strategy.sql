-- Remember which chunking strategy produced a document's chunks, so changing the configured
-- strategy re-chunks documents on the next ingestion run even if their text is unchanged.
ALTER TABLE documents
  ADD COLUMN chunking_strategy text NOT NULL DEFAULT 'subsection'
  CHECK (chunking_strategy IN ('subsection', 'chapter'));
