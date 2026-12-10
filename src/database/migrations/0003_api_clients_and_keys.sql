-- API clients (who is calling, and which team they belong to) and their keys.
--
-- A client's team is fixed here, server-side. It is never taken from a request.
-- Keys are stored ONLY as SHA-256 digests (32 bytes). The raw key is shown once at creation
-- and cannot be recovered from the database.

CREATE TABLE api_clients (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  team       text NOT NULL CHECK (team IN ('hr', 'finance', 'general')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id  uuid NOT NULL REFERENCES api_clients (id) ON DELETE CASCADE,
  key_hash   bytea NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Non-null means revoked; revoked keys never authenticate.
  revoked_at timestamptz
);

CREATE INDEX api_keys_client_id_idx ON api_keys (client_id);
