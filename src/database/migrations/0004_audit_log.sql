-- Audit log: one row per external call (time, team, tool, query, outcome).
-- Deliberately has no column for API keys, answers, or document content.
-- `team` and `query` are null for unauthenticated calls (the caller's team is unknown, and
-- queries from unauthenticated callers are not recorded).

CREATE TABLE audit_log (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts      timestamptz NOT NULL DEFAULT now(),
  team    text CHECK (team IS NULL OR team IN ('hr', 'finance', 'general')),
  tool    text NOT NULL CHECK (tool IN ('ask', 'search_knowledge', 'get_document_section', 'list_sources')),
  query   text,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'not_found', 'unauthorized', 'error'))
);

CREATE INDEX audit_log_ts_idx ON audit_log (ts);

-- Append-only: rows can be inserted but never edited or deleted through normal SQL.
CREATE FUNCTION audit_log_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_reject_mutation();
