-- Phase 1: enable the pgvector extension used for chunk embeddings.
-- Business tables (documents, chunks, api_keys, audit_log) arrive in later phases.
CREATE EXTENSION IF NOT EXISTS vector;
