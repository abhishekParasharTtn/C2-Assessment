-- Documents and their searchable chunks.
--
-- `team` is the document's visibility tag: hr, finance or all. It is the ONLY input to access
-- decisions (front-matter fields such as `confidentiality` are stored but never consulted).
-- Visibility is enforced in server code (src/auth/authorization.ts); the CHECK below only
-- guarantees that no document can be stored with a tag the server does not understand.

CREATE TABLE documents (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  doc_id          text NOT NULL,
  version         text NOT NULL,
  title           text NOT NULL,
  team            text NOT NULL CHECK (team IN ('hr', 'finance', 'all')),
  doc_date        date NOT NULL,
  status          text NOT NULL,
  confidentiality text,
  -- Exactly one version of a doc_id may be current; only current versions are searchable.
  is_current      boolean NOT NULL DEFAULT false,
  content_hash    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (doc_id, version)
);

CREATE UNIQUE INDEX documents_one_current_per_doc ON documents (doc_id) WHERE is_current;
CREATE INDEX documents_current_team_idx ON documents (team) WHERE is_current;

CREATE TABLE document_chunks (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id    bigint NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  -- Stable slug of the heading (e.g. "band-structure"), used by get_document_section.
  section_id     text NOT NULL,
  heading        text NOT NULL,
  -- Parent chapter heading for numbered handbook subsections; null for flat documents.
  parent_heading text,
  position       integer NOT NULL,
  content        text NOT NULL,
  -- Dimension is left unconstrained until the embedding model is fixed (Phase 2 adds it).
  embedding      vector,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, section_id),
  UNIQUE (document_id, position)
);
