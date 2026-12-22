-- New D1 database only; never run on a production DB without a backup and cutover plan.
CREATE TABLE IF NOT EXISTS like_totals (
  canonical_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, mode TEXT NOT NULL,
  bucket INTEGER NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'public',
  pen_name TEXT, total INTEGER NOT NULL DEFAULT 0 CHECK(total>=0)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS like_totals_mode_bucket ON like_totals(mode,bucket);
CREATE TABLE IF NOT EXISTS like_daily (
  day TEXT NOT NULL, canonical_id TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0 CHECK(total>=0),
  PRIMARY KEY(day, canonical_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS like_events (
  day TEXT NOT NULL, client_id TEXT NOT NULL, canonical_id TEXT NOT NULL,
  live INTEGER NOT NULL DEFAULT 1 CHECK(live IN (0,1)),
  PRIMARY KEY(day, client_id, canonical_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS usage_seen (
  day TEXT NOT NULL, device_id TEXT NOT NULL, live INTEGER NOT NULL DEFAULT 1 CHECK(live IN (0,1)),
  PRIMARY KEY(day, device_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS usage_metrics (
  day TEXT NOT NULL, metric TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0 CHECK(total>=0),
  PRIMARY KEY(day, metric)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hof_snapshots (day TEXT PRIMARY KEY, payload TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS counter_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

-- INSERT of a new valid vote and all aggregates commit atomically.
-- Imported historical dedupe records use live=0: do not add their counts again.
CREATE TRIGGER IF NOT EXISTS like_events_after_insert AFTER INSERT ON like_events
WHEN NEW.live=1
BEGIN
  UPDATE like_totals SET total=total+1 WHERE canonical_id=NEW.canonical_id;
  INSERT INTO like_daily(day,canonical_id,total) VALUES (NEW.day,NEW.canonical_id,1)
    ON CONFLICT(day,canonical_id) DO UPDATE SET total=total+1;
  INSERT INTO usage_metrics(day,metric,total) VALUES (NEW.day,'likes',1)
    ON CONFLICT(day,metric) DO UPDATE SET total=total+1;
END;
CREATE TRIGGER IF NOT EXISTS usage_seen_after_insert AFTER INSERT ON usage_seen
WHEN NEW.live=1
BEGIN
  INSERT INTO usage_metrics(day,metric,total) VALUES (NEW.day,'users',1)
    ON CONFLICT(day,metric) DO UPDATE SET total=total+1;
END;
