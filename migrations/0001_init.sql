-- Courier schema, from the functional spec (docs/design/03-functional-spec.md) §3, §10 A3/A5.
-- Times are ISO 8601 UTC text. Ids are ULIDs unless stated. Booleans are 0/1.

-- 3.1 Settings and identity (single row, id = 1)
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner_sub TEXT,
  owner_email TEXT,
  owner_set_at TEXT,
  kill_switch INTEGER NOT NULL DEFAULT 0,
  kill_switch_reason TEXT,
  kill_switch_at TEXT,
  retention_metadata_days INTEGER NOT NULL DEFAULT 90,
  retention_bodies_days INTEGER NOT NULL DEFAULT 7 CHECK (retention_bodies_days BETWEEN 0 AND 7),
  retention_inbound_days INTEGER NOT NULL DEFAULT 30,
  inbound_size_cap_bytes INTEGER NOT NULL DEFAULT 26214400,
  alert_bounce_rate_pct INTEGER NOT NULL DEFAULT 5,
  alert_bounce_min_recipients INTEGER NOT NULL DEFAULT 20,
  alert_cooldown_hours INTEGER NOT NULL DEFAULT 6,
  alert_quota_pct INTEGER NOT NULL DEFAULT 80,
  alert_to TEXT,
  token_fingerprint TEXT,
  token_checked_at TEXT,
  token_permissions_json TEXT,
  installed_version TEXT,
  wizard_step TEXT,
  db_size_bytes_last INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3.2 Domains
CREATE TABLE domains (
  id TEXT PRIMARY KEY,
  zone_id TEXT NOT NULL,
  zone_name TEXT NOT NULL,
  name TEXT NOT NULL,
  cf_subdomain_id TEXT,
  onboarding_stage TEXT NOT NULL DEFAULT 'created' CHECK (onboarding_stage IN ('created','records_added','dns_ready','drop_set','drop_confirmed','subscribed','done','failed')),
  onboarding_error TEXT,
  onboarding_failed_stage TEXT,
  dmarc_policy TEXT NOT NULL DEFAULT 'reject' CHECK (dmarc_policy IN ('reject','none')),
  probe_json TEXT,
  stage_lock_until TEXT,
  stage_lock_token TEXT,
  sending_state TEXT NOT NULL DEFAULT 'pending' CHECK (sending_state IN ('pending','verified','failed')),
  sending_reason TEXT,
  dns_json TEXT,
  drop_suppressed INTEGER NOT NULL DEFAULT 0,
  drop_suppressed_confirmed_at TEXT,
  preview_enabled INTEGER NOT NULL DEFAULT 0,
  receiving_state TEXT NOT NULL DEFAULT 'off' CHECK (receiving_state IN ('off','enabled','degraded')),
  receiving_reason TEXT,
  receiving_default TEXT NOT NULL DEFAULT 'forward_owner' CHECK (receiving_default IN ('forward_owner','drop','store')),
  event_subscription_id TEXT,
  subscription_ok_at TEXT,
  events_last_seen_at TEXT,
  owned_json TEXT NOT NULL DEFAULT '{"records":[],"subscription":false,"routing_enabled_by_us":false,"catch_all_by_us":false}',
  last_checked_at TEXT,
  removed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX domains_name ON domains (name);

-- 3.3 Apps, keys, grants, budgets
CREATE TABLE apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused')),
  paused_reason TEXT,
  default_from TEXT,
  recipient_allow_json TEXT,
  body_retention INTEGER NOT NULL DEFAULT 0,
  daily_budget_recipients INTEGER,
  burst_per_minute INTEGER,
  webhook_url TEXT,
  webhook_state TEXT NOT NULL DEFAULT 'off' CHECK (webhook_state IN ('off','active','failing')),
  is_system INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  archive_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX apps_name ON apps (lower(name));

CREATE TABLE keys (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id),
  prefix TEXT NOT NULL,
  hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','grace','revoked')),
  grace_until TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX keys_app ON keys (app_id);
CREATE INDEX keys_prefix ON keys (prefix);

CREATE TABLE grants (
  app_id TEXT NOT NULL REFERENCES apps(id),
  domain_id TEXT NOT NULL REFERENCES domains(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_id, domain_id)
);

CREATE TABLE budgets (
  app_id TEXT NOT NULL,
  day TEXT NOT NULL,
  limit_recipients INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app_id, day)
);

CREATE TABLE bursts (
  app_id TEXT NOT NULL,
  minute TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app_id, minute)
);

CREATE TABLE webhook_secrets (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id),
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','retiring')),
  retire_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX webhook_secrets_app ON webhook_secrets (app_id, state);

-- 3.4 Admission and idempotency
CREATE TABLE idem (
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  attempt_id TEXT,
  response_status INTEGER,
  response_json TEXT,
  state TEXT NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed','done')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_id, key)
);
CREATE INDEX idem_expires ON idem (expires_at);
CREATE INDEX idem_attempt ON idem (attempt_id);

CREATE TABLE rejections (
  id TEXT PRIMARY KEY,
  app_id TEXT,
  key_prefix TEXT,
  reason TEXT NOT NULL,
  detail TEXT,
  request_ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX rejections_created ON rejections (created_at);
CREATE INDEX rejections_ip_created ON rejections (request_ip, created_at);

-- 3.5 Outbound
CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  key_id TEXT,
  domain_id TEXT,
  idem_key TEXT,
  fingerprint TEXT,
  from_addr TEXT NOT NULL,
  from_name TEXT,
  reply_to TEXT,
  subject TEXT NOT NULL,
  recipient_count INTEGER NOT NULL,
  charged INTEGER NOT NULL DEFAULT 0,
  budget_day TEXT,
  refunded_at TEXT,
  size_bytes INTEGER,
  tags_json TEXT,
  headers_json TEXT,
  attachments_json TEXT,
  body_r2_key TEXT,
  body_expires_at TEXT,
  state TEXT NOT NULL DEFAULT 'accepted' CHECK (state IN ('accepted','sent','partial','failed','unknown','rejected')),
  reason TEXT,
  cf_message_id TEXT,
  rfc_message_id TEXT,
  cf_error_code TEXT,
  cf_error_text TEXT,
  response_status INTEGER,
  response_json TEXT,
  request_ip TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX attempts_created ON attempts (created_at);
CREATE INDEX attempts_app_created ON attempts (app_id, created_at);
CREATE INDEX attempts_domain_created ON attempts (domain_id, created_at);
CREATE INDEX attempts_cf_message ON attempts (cf_message_id);
CREATE INDEX attempts_state_created ON attempts (state, created_at);
CREATE INDEX attempts_body_expires ON attempts (body_expires_at) WHERE body_expires_at IS NOT NULL;
CREATE INDEX attempts_from_created ON attempts (from_addr, created_at);

CREATE TABLE recipients (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  address TEXT NOT NULL,
  address_norm TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('to','cc','bcc')),
  status TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted','sent','delivered','deferred','bounced_soft','bounced_hard','failed','rejected','suppressed','complained','unknown')),
  terminal INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0,
  rank INTEGER NOT NULL DEFAULT 0,
  last_event_at TEXT,
  reason TEXT,
  provider TEXT,
  delivery_ms INTEGER,
  next_check_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (attempt_id, address_norm)
);
CREATE INDEX recipients_address_created ON recipients (address_norm, created_at);
CREATE INDEX recipients_due ON recipients (terminal, next_check_at);
CREATE INDEX recipients_attempt ON recipients (attempt_id);
CREATE INDEX recipients_status_created ON recipients (status, created_at);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  cf_message_id TEXT,
  recipient_norm TEXT,
  type TEXT NOT NULL,
  terminal INTEGER,
  payload_json TEXT,
  payload_truncated INTEGER NOT NULL DEFAULT 0,
  event_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  attempt_id TEXT,
  recipient_id TEXT,
  run_token TEXT,
  applied_at TEXT
);
CREATE INDEX events_unapplied ON events (attempt_id) WHERE applied_at IS NULL AND recipient_id IS NOT NULL;
CREATE INDEX events_message_recipient ON events (cf_message_id, recipient_norm);
CREATE INDEX events_attempt ON events (attempt_id);
CREATE INDEX events_received ON events (received_at);

-- 3.6 Inbound
CREATE TABLE rules (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL REFERENCES domains(id),
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  match_type TEXT NOT NULL CHECK (match_type IN ('exact','wildcard','catch_all')),
  match_value TEXT,
  sender_filter_json TEXT,
  max_size_bytes INTEGER,
  action TEXT NOT NULL CHECK (action IN ('forward','webhook','store','drop')),
  action_target TEXT,
  action_app_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  disabled_reason TEXT,
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX rules_domain_position ON rules (domain_id, position);

CREATE TABLE inbound (
  id TEXT PRIMARY KEY,
  domain_id TEXT,
  rule_id TEXT,
  stage TEXT NOT NULL DEFAULT 'received' CHECK (stage IN ('received','stored','queued','done')),
  rfc_message_id TEXT,
  envelope_from TEXT NOT NULL,
  envelope_to TEXT NOT NULL,
  from_header TEXT,
  subject TEXT,
  size_bytes INTEGER NOT NULL,
  headers_json TEXT,
  auth_json TEXT,
  action TEXT,
  outcome TEXT CHECK (outcome IN ('forwarded','stored','webhook_queued','webhook_delivered','webhook_dead','dropped','rejected','forward_failed','loop_dropped','unknown')),
  reason TEXT,
  raw_r2_key TEXT,
  parsed_r2_key TEXT,
  attachments_json TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX inbound_created ON inbound (created_at);
CREATE INDEX inbound_domain_created ON inbound (domain_id, created_at);
CREATE INDEX inbound_to_created ON inbound (envelope_to, created_at);
CREATE INDEX inbound_from_created ON inbound (envelope_from, created_at);
CREATE INDEX inbound_expires ON inbound (expires_at);
CREATE INDEX inbound_stage_created ON inbound (stage, created_at);

CREATE TABLE inbound_seen (
  dedup_key TEXT PRIMARY KEY,
  inbound_id TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL
);
CREATE INDEX inbound_seen_expires ON inbound_seen (expires_at);

-- 3.7 Webhooks to apps
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  recipient_id TEXT,
  payload_json TEXT,
  payload_r2_key TEXT,
  endpoint_url TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','queued','delivered','retrying','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_error TEXT,
  next_at TEXT,
  deadline_at TEXT NOT NULL,
  lease_until TEXT,
  delivered_at TEXT,
  dead_at TEXT,
  replay_of TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX deliveries_app_state_created ON deliveries (app_id, state, created_at);
CREATE INDEX deliveries_subject ON deliveries (subject_id);
CREATE INDEX deliveries_outbox ON deliveries (state, next_at);
CREATE INDEX deliveries_created ON deliveries (created_at);
CREATE UNIQUE INDEX deliveries_original_event ON deliveries (app_id, event_id) WHERE replay_of = '';

-- 3.8 Suppressions (cache of Cloudflare's list)
CREATE TABLE suppressions (
  address_norm TEXT NOT NULL,
  scope TEXT NOT NULL,
  reason TEXT,
  source TEXT,
  cf_id TEXT,
  expires_at TEXT,
  read_only INTEGER NOT NULL DEFAULT 0,
  last_hit_attempt_id TEXT,
  synced_at TEXT NOT NULL,
  misses INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (address_norm, scope)
);

-- 3.9 Operations
CREATE TABLE jobs (
  name TEXT PRIMARY KEY,
  lease_until TEXT,
  run_token TEXT,
  cursor_json TEXT,
  last_run_at TEXT,
  last_ok_at TEXT,
  last_error TEXT,
  runs INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE dead_letters (
  id TEXT PRIMARY KEY,
  queue TEXT NOT NULL,
  app_id TEXT,
  body_json TEXT,
  error TEXT,
  received_at TEXT NOT NULL,
  replayed_at TEXT
);
CREATE INDEX dead_letters_received ON dead_letters (received_at);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('bounce_rate','domain_failed','quota_daily','allowance_monthly','reputation','token_failed','events_silent','forward_failed','db_size')),
  scope TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','resolved')),
  opened_at TEXT NOT NULL,
  resolved_at TEXT,
  acknowledged_at TEXT,
  last_notified_at TEXT,
  recovery_notified_at TEXT,
  detail_json TEXT
);
CREATE INDEX alerts_state_opened ON alerts (state, opened_at);
CREATE INDEX alerts_kind_scope ON alerts (kind, scope);

CREATE TABLE audit (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail_json TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX audit_created ON audit (created_at);

-- Seeds
INSERT INTO settings (id, created_at, updated_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
INSERT INTO apps (id, name, description, is_system, body_retention, created_at, updated_at)
  VALUES ('app_system', 'courier', 'System app: wizard test sends and alert emails. No key, every sendable domain, unlimited budget.', 1, 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
INSERT INTO jobs (name) VALUES ('reconcile'), ('outbox'), ('sync'), ('retention');
