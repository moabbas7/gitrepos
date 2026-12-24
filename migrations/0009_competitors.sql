-- Competitors part of the learning run (jobs/competitors.ts, lib/competitors), daily before the
-- learning step. Only that job writes these tables; rows older than 90 days are deleted by it.
-- Private except competitor_reads, which /health shows without the follower counts.
-- Writes: about 60 rows a day.

-- One row per source per UK day. It is written before the reading starts, so a retry on the same
-- day never reads Instagram twice.
CREATE TABLE competitor_reads (
  day        TEXT NOT NULL,
  source     TEXT NOT NULL,                      -- 'instagram:<handle>' | 'site:<host>'
  status     TEXT NOT NULL CHECK (status IN ('started', 'ok', 'partial', 'failed')),
  method     TEXT,                               -- instaloader | camoufox | http
  posts      INTEGER NOT NULL DEFAULT 0,         -- posts (or repos on the site) read
  followers  INTEGER,
  reason     TEXT,                               -- a fixed code (jobs/competitors/read.py), never page text
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, source)
) WITHOUT ROWID;

-- One row per post per day it was read. Null = not public, never 0.
CREATE TABLE competitor_posts (
  account    TEXT NOT NULL,
  shortcode  TEXT NOT NULL,
  day        TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('reel', 'carousel', 'photo')),
  posted_at  TEXT NOT NULL,
  caption    TEXT NOT NULL,
  views      INTEGER,                            -- reels only
  likes      INTEGER,
  comments   INTEGER,
  hashtags   TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (account, shortcode, day)
) WITHOUT ROWID;

-- Repos on the competitor's own trending page.
CREATE TABLE competitor_repos (
  day        TEXT NOT NULL,
  source     TEXT NOT NULL,
  rank       INTEGER NOT NULL,
  full_name  TEXT NOT NULL,                      -- lower-cased owner/name
  PRIMARY KEY (day, source, rank)
) WITHOUT ROWID;

-- The Competitors text of the day's brief and the numbers behind it.
CREATE TABLE competitor_analysis (
  day        TEXT PRIMARY KEY,
  brief      TEXT NOT NULL,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
