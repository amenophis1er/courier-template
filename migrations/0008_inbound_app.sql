-- inbound messages belong to an app (the rule's), whether or not it has a webhook, so an app can list them.
-- app_seq orders them by when they became the app's (commit order, not receive time), so a poller never misses one.
-- It comes from a counter that only grows: max(app_seq) would go back once retention deleted the newest rows.
ALTER TABLE inbound ADD COLUMN app_id TEXT;
ALTER TABLE inbound ADD COLUMN app_seq INTEGER;
UPDATE inbound SET app_id = (SELECT d.app_id FROM deliveries d WHERE d.subject_id = inbound.id AND d.event_type = 'inbound.received' ORDER BY d.created_at, d.id LIMIT 1)
  WHERE app_id IS NULL;
UPDATE inbound SET app_seq = s.n
  FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS n FROM inbound WHERE app_id IS NOT NULL) AS s
  WHERE s.id = inbound.id;
CREATE UNIQUE INDEX inbound_app_seq ON inbound (app_seq);
CREATE INDEX inbound_app ON inbound (app_id, app_seq);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT OR REPLACE INTO counters (name, value) SELECT 'inbound_seq', coalesce(max(app_seq), 0) FROM inbound;
