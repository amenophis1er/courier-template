-- D18: "the latest delivery of an event" (Replay all dead, and the guard in each bulk replay) looks deliveries up
-- by app and event. deliveries_original_event covers originals only (replay_of = ''), so without this every dead row
-- scanned the app's whole delivery history.
CREATE INDEX deliveries_app_event_created ON deliveries (app_id, event_id, created_at);
