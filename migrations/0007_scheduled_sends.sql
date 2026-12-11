-- scheduled sends (Resend's scheduled_at, PATCH /emails/:id, POST /emails/:id/cancel).
-- A scheduled email is admitted at once (checked, charged, its attempt and recipients written) and waits in send_jobs like a
-- batch email; its queued_at is the time it is due, so the queue's late and give-up rules count from then.
-- scheduled_at: the time asked for (null: sent at once). canceled_at: canceled before it left (state failed, reason canceled).
ALTER TABLE attempts ADD COLUMN scheduled_at TEXT;
ALTER TABLE attempts ADD COLUMN canceled_at TEXT;
