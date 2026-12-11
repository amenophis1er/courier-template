-- test keys (cr_test_…). Emails sent with one are checked like any other and recorded, but never reach Cloudflare
-- and are not charged to the daily budget; the attempt says so for good, whatever happens to the key later.
ALTER TABLE keys ADD COLUMN mode TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'test'));
ALTER TABLE attempts ADD COLUMN sandbox INTEGER NOT NULL DEFAULT 0;
CREATE INDEX attempts_sandbox_created ON attempts (sandbox, created_at) WHERE sandbox = 1;
