-- passkeys as a way into the dashboard, alone or layered behind Cloudflare Access.
-- settings.auth_mode: NULL (undecided: Access when its secrets exist, else the install page), 'access', 'passkey' or
-- 'both' (Access at the edge and a passkey inside). A passkey belongs to the owner; a session is a browser signed in
-- with one (cookie holds a random id, the row its hash).
ALTER TABLE settings ADD COLUMN auth_mode TEXT CHECK (auth_mode IN ('access','passkey','both'));
-- An install owned before this migration was owned through Access: say so, so that losing the Access secrets fails closed.
UPDATE settings SET auth_mode = 'access' WHERE id = 1 AND owner_sub IS NOT NULL AND auth_mode IS NULL;

-- One-use tokens of the ceremonies, consumed atomically (DELETE … RETURNING): registration tickets, WebAuthn challenges,
-- and the claim codes already spent (kind 'spent', never expiring: a code opens one registration, ever).
CREATE TABLE auth_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ticket','challenge','spent')),
  payload_json TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT
);
CREATE INDEX auth_tokens_expiry ON auth_tokens (expires_at);

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,              -- credential id, base64url
  owner_sub TEXT NOT NULL,
  public_key TEXT NOT NULL,         -- COSE public key, base64url
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT,
  device_type TEXT,                 -- singleDevice | multiDevice
  backed_up INTEGER NOT NULL DEFAULT 0,
  rp_id TEXT NOT NULL,              -- the host it was registered on; it only works there
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  passkey_id TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ua TEXT,
  ip TEXT
);
CREATE INDEX sessions_owner ON sessions (owner_sub, expires_at);
