-- POST /emails/batch admits in the request and sends from the courier-jobs queue.
-- queued_at: the attempt waits for the queue (set at admission). dispatched_at: the consumer claimed it and called Cloudflare
-- (at most once: the claim is a conditional UPDATE). send_jobs holds the message until it is sent (payload ids-only rule: the
-- queue message carries the attempt id; the body stays in D1, deleted once sent or abandoned).
ALTER TABLE attempts ADD COLUMN queued_at TEXT;
ALTER TABLE attempts ADD COLUMN dispatched_at TEXT;
CREATE TABLE send_jobs (
  attempt_id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX attempts_queued ON attempts (queued_at) WHERE queued_at IS NOT NULL AND dispatched_at IS NULL;
