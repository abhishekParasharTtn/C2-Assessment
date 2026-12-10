-- POST /ask audit support.
--
-- * Two new outcomes for calls that are rejected before reaching the agent: the caller exceeded
--   a rate limit, or sent a malformed request. Both are still attributable to a team.
-- * request_id ties an audit row to the X-Request-Id of the HTTP response and the application
--   log line for the same request. Nullable: MCP tool calls recorded earlier have none.
ALTER TABLE audit_log DROP CONSTRAINT audit_log_outcome_check;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_outcome_check
  CHECK (outcome IN ('ok', 'not_found', 'unauthorized', 'error', 'rate_limited', 'invalid_request'));

ALTER TABLE audit_log ADD COLUMN request_id text;
