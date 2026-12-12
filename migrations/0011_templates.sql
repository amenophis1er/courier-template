-- templates, sent with Resend's `template: { id, variables }`. One account-wide list (as on Resend): any app may
-- send a published template, from a domain granted to it. A template holds its draft; publishing copies the draft into a
-- numbered, immutable version, and the template points at the version that is sent.
CREATE TABLE templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Usable in place of the id (template.id, every path); letters, digits, dot, underscore, dash. Freed on delete.
  alias TEXT UNIQUE,
  -- The draft, edited in place.
  subject TEXT,
  from_addr TEXT,
  reply_to TEXT,
  html TEXT NOT NULL,
  text TEXT,
  variables_json TEXT NOT NULL DEFAULT '[]',
  -- The version sends use; null until the first publish. draft_changed: the draft differs from it.
  current_version_id TEXT,
  draft_changed INTEGER NOT NULL DEFAULT 1,
  published_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX templates_live ON templates (deleted_at, updated_at);

CREATE TABLE template_versions (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  subject TEXT,
  from_addr TEXT,
  reply_to TEXT,
  html TEXT NOT NULL,
  text TEXT,
  variables_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (template_id, number)
);

-- The Log records which template version an email was rendered from.
ALTER TABLE attempts ADD COLUMN template_id TEXT;
ALTER TABLE attempts ADD COLUMN template_version_id TEXT;
