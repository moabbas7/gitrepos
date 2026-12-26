-- Weekly long-form YouTube video (longform.yml, lib/longform). Used by nothing else.

-- One row per week and mode, so a dry run or a private test never blocks the live video. The row is
-- marked IN_FLIGHT before the upload starts, so a video can never be uploaded twice:
--   WORKING   : a run is choosing repos, writing, or rendering (nothing sent; safe to retry when stale)
--   FAILED    : the run failed before anything was uploaded (retried)
--   RENDERED  : dry-run: rendered and checked, nothing uploaded
--   IN_FLIGHT : upload about to start / in progress
--   CHECK     : unclear if YouTube has it; never uploaded again, only looked up by its tag
--   UPLOADED  : on YouTube as asked (private; live: with its publish time)
--   PUBLIC    : live: confirmed public
--   ERROR     : on YouTube, but not as asked (e.g. still private after its time)
CREATE TABLE longform_videos (
  id           TEXT NOT NULL,                    -- longform-2027-01-03 (its Sunday), private re-tests: ...-2
  mode         TEXT NOT NULL CHECK (mode IN ('dry-run', 'private', 'live')),
  week         TEXT NOT NULL,                    -- the Sunday, UK date
  publish_at   TEXT NOT NULL,                    -- ISO UTC
  status       TEXT NOT NULL CHECK (status IN ('WORKING', 'FAILED', 'RENDERED', 'IN_FLIGHT', 'CHECK', 'UPLOADED', 'PUBLIC', 'ERROR')),
  family       TEXT,                             -- alternatives | best | trending | theme
  variant      TEXT,                             -- e.g. best-agents, theme-hidden-gems
  title        TEXT,
  repos        TEXT NOT NULL DEFAULT '[]',       -- [{id, fullName}]
  script       TEXT,                             -- the checked script (JSON), reused by a retry
  youtube_id   TEXT,
  privacy      TEXT,                             -- as read back
  processing   TEXT,                             -- as read back
  duration_sec INTEGER,
  thumbnail    TEXT CHECK (thumbnail IN ('set', 'failed')),
  problem      TEXT,                             -- something for a person to look at, with the video otherwise fine
  note         TEXT,
  attempts     INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (id, mode)
) WITHOUT ROWID;

-- The teaser on Instagram and TikTok, live videos only. READY: the clip is in Buffer's media store, no
-- post exists yet (it is created once the video is confirmed public). The rest as in channel_posts.
CREATE TABLE longform_teasers (
  id             TEXT NOT NULL PRIMARY KEY,      -- <video id>:<channel>
  video_id       TEXT NOT NULL,
  channel        TEXT NOT NULL CHECK (channel IN ('instagram', 'tiktok')),
  slot_at        TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('READY', 'IN_FLIGHT', 'CHECK', 'SCHEDULED', 'PUBLISHED', 'FAILED', 'NEEDS_REVIEW', 'ERROR', 'SKIPPED')),
  caption        TEXT NOT NULL,
  asset_id       TEXT,
  buffer_post_id TEXT,
  link           TEXT,
  note           TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
) WITHOUT ROWID;
CREATE UNIQUE INDEX longform_teasers_once ON longform_teasers (video_id, channel);

-- Prices read from official pricing pages, one row per tool and day.
CREATE TABLE longform_prices (
  tool       TEXT NOT NULL,
  day        TEXT NOT NULL,                      -- UTC date it was read
  plan       TEXT NOT NULL,
  usd_month  REAL NOT NULL,
  billed     TEXT,                               -- annual | monthly, when the page says so
  starts_at  INTEGER NOT NULL DEFAULT 0,         -- 1: the page says "from"
  url        TEXT NOT NULL,                      -- after redirects
  quote      TEXT NOT NULL,                      -- the page's own words
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (tool, day)
) WITHOUT ROWID;
