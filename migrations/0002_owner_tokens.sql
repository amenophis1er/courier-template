-- (owner side): what lets an agent operate Courier. A row in owner_tokens is a connection: either a manual token
-- issued from Settings (shown once, stored hashed) or an OAuth connection approved on the consent page. OAuth clients,
-- one-time codes and access/refresh tokens follow the MCP authorization spec (OAuth 2.1, PKCE, RFC 7591/8414/9728).
CREATE TABLE owner_tokens (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('manual','oauth')),
  name TEXT NOT NULL,
  prefix TEXT,
  hash TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('read','operate')),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  oauth_client_id TEXT,
  created_by TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX owner_tokens_hash ON owner_tokens (hash);

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  owner_sub TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('read','operate')),
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  connection_id TEXT NOT NULL REFERENCES owner_tokens(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX oauth_tokens_connection ON oauth_tokens (connection_id);
