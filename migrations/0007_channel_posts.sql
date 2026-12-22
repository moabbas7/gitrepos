-- TikTok and YouTube copies of carousels, launch posts and reels (lib/channels). One row per
-- (post, channel), claimed before anything is sent to Buffer, so a post can never go out twice on a
-- channel and each channel's outcome stands alone. The Instagram post keeps its own table
-- (social_posts, launch_posts, reels_journal), which this code never writes. Statuses are those of
-- launch_posts (0006_extras.sql), plus:
--   SKIPPED : not posted on purpose (Buffer's daily limit, skip-post, or a repo hidden before the slot)
CREATE TABLE channel_posts (
  id             TEXT NOT NULL,                  -- <post_id>:<channel>
  mode           TEXT NOT NULL CHECK (mode = 'live'),
  post_id        TEXT NOT NULL,                  -- daily-2026-12-22-0621 | weekly-... | launch-... | gitrepos_insta_012
  channel        TEXT NOT NULL CHECK (channel IN ('tiktok', 'youtube')),
  kind           TEXT NOT NULL CHECK (kind IN ('daily', 'weekly', 'launch', 'reel')),
  date_uk        TEXT NOT NULL,
  slot_at        TEXT NOT NULL,                  -- ISO UTC, same as the Instagram post
  status         TEXT NOT NULL CHECK (status IN ('PREPARING', 'IN_FLIGHT', 'CHECK', 'SCHEDULED', 'PUBLISHED', 'FAILED', 'NEEDS_REVIEW', 'ERROR', 'SKIPPED')),
  title          TEXT,
  caption        TEXT,                           -- exactly as sent
  media          INTEGER NOT NULL DEFAULT 0,     -- images, or 1 video
  buffer_post_id TEXT,
  link           TEXT,
  note           TEXT,
  attempts       INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (id, mode)
) WITHOUT ROWID;
CREATE UNIQUE INDEX channel_posts_post ON channel_posts (post_id, channel, mode);
CREATE INDEX channel_posts_slot ON channel_posts (slot_at);
