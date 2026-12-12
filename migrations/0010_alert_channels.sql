-- alerts reach the owner by email and, optionally, a signed webhook (Slack, Discord, ntfy or your own), with
-- kinds that can be muted, quiet hours and four new triggers. SQLite cannot change a CHECK, so the alerts table is rebuilt.
CREATE TABLE alerts_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('bounce_rate','domain_failed','quota_daily','allowance_monthly','reputation','token_failed','events_silent','forward_failed','db_size','complaint_rate','webhook_failing','budget_near','key_grace')),
  scope TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','resolved')),
  opened_at TEXT NOT NULL,
  resolved_at TEXT,
  acknowledged_at TEXT,
  last_notified_at TEXT,
  recovery_notified_at TEXT,
  detail_json TEXT,
  -- Rows from before this migration are never sent to a webhook, opening or recovery (the INSERT below stamps both).
  -- The webhook channel, stamped apart from email: sent (or given up) for the opening and for the recovery.
  hook_notified_at TEXT,
  hook_recovery_notified_at TEXT,
  hook_attempts INTEGER NOT NULL DEFAULT 0,
  hook_error TEXT,
  -- When the opening actually reached the webhook (not given up, not skipped): the cooldown counts it like an email.
  hook_sent_at TEXT
);
INSERT INTO alerts_new (id, kind, scope, state, opened_at, resolved_at, acknowledged_at, last_notified_at, recovery_notified_at, detail_json, hook_notified_at, hook_recovery_notified_at)
  SELECT id, kind, scope, state, opened_at, resolved_at, acknowledged_at, last_notified_at, recovery_notified_at, detail_json, opened_at, opened_at
  FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE INDEX alerts_state_opened ON alerts (state, opened_at);
CREATE INDEX alerts_kind_scope ON alerts (kind, scope);

ALTER TABLE settings ADD COLUMN alert_complaint_rate_pct REAL NOT NULL DEFAULT 0.3;
ALTER TABLE settings ADD COLUMN alert_webhook_url TEXT;
ALTER TABLE settings ADD COLUMN alert_webhook_secret_ct TEXT;
ALTER TABLE settings ADD COLUMN alert_webhook_secret_iv TEXT;
-- JSON array of muted kinds: their alerts still open in the dashboard, but nobody is told.
ALTER TABLE settings ADD COLUMN alert_kinds_off TEXT NOT NULL DEFAULT '[]';
-- Quiet hours: notices wait from start to end (hours 0-23, end exclusive) in the time zone, then go out as one digest.
ALTER TABLE settings ADD COLUMN alert_quiet_start INTEGER;
ALTER TABLE settings ADD COLUMN alert_quiet_end INTEGER;
ALTER TABLE settings ADD COLUMN alert_quiet_tz TEXT NOT NULL DEFAULT 'UTC';
-- When a key was rotated. Keys already in grace: updated_at is the best guess.
ALTER TABLE keys ADD COLUMN rotated_at TEXT;
UPDATE keys SET rotated_at = updated_at WHERE state = 'grace';
