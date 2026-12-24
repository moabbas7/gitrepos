-- Auto-learn loop (jobs/learn.ts, lib/learning), daily at about 02:00 UK. Only that job writes these
-- tables. The posting jobs read learn_weights (lib/learning/apply.ts) and nothing else here.
-- Writes: about 300 rows a day.

-- One row per Buffer post per UK day.
CREATE TABLE learn_snapshots (
  buffer_post_id     TEXT NOT NULL,
  day                TEXT NOT NULL,              -- UK day of the run
  platform           TEXT NOT NULL CHECK (platform IN ('instagram', 'tiktok', 'youtube')),
  metrics            TEXT NOT NULL,              -- JSON, only what the network reported
  metrics_updated_at TEXT,                       -- when Buffer last read the network
  created_at         TEXT NOT NULL,
  PRIMARY KEY (buffer_post_id, day)
) WITHOUT ROWID;

-- One row per post and platform: its features, latest metrics and score.
CREATE TABLE learn_posts (
  buffer_post_id     TEXT PRIMARY KEY,
  post_id            TEXT NOT NULL,              -- daily-... | weekly-... | launch-... | story-... | gitrepos_insta_012
  platform           TEXT NOT NULL CHECK (platform IN ('instagram', 'tiktok', 'youtube')),
  type               TEXT NOT NULL CHECK (type IN ('carousel', 'recap', 'launch', 'reel', 'story')),
  sent_at            TEXT NOT NULL,
  features           TEXT NOT NULL,              -- JSON (lib/learning/features.ts)
  metrics            TEXT,                       -- JSON, null until Buffer has any
  metrics_updated_at TEXT,
  score              REAL,                       -- 100 = typical for the platform, null = can't be scored
  updated_at         TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX learn_posts_sent ON learn_posts (sent_at);

-- Weights per UK day, so changes can be capped and traced. The newest day is the current one.
CREATE TABLE learn_weights (
  day     TEXT NOT NULL,
  dim     TEXT NOT NULL CHECK (dim IN ('theme', 'hook')),
  key     TEXT NOT NULL,
  weight  REAL NOT NULL,
  samples INTEGER NOT NULL,
  reason  TEXT NOT NULL,
  PRIMARY KEY (day, dim, key)
) WITHOUT ROWID;

-- One report per UK day. `public` is what /health may show; `private` (numbers, brief) stays in D1.
CREATE TABLE learn_reports (
  day        TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'failed')),
  public     TEXT NOT NULL,
  private    TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;

-- The Excel log as it was before each write (last 7), base64 in parts. Never stored anywhere public.
CREATE TABLE learn_log_backups (
  id         TEXT NOT NULL,                      -- ISO time of the write
  part       INTEGER NOT NULL,
  data       TEXT NOT NULL,
  PRIMARY KEY (id, part)
) WITHOUT ROWID;
