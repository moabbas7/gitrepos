-- Automated Instagram/TikTok carousels (jobs/social.ts, brand/content-guide.md).
--
-- One row per post slot. The id is the slot id (daily-2026-12-14-0621, weekly-2026-12-18), so a
-- slot can only ever be generated once, and skip-post can pre-mark a slot before it is generated.
--   generated : slides rendered, images published, caption validated; not yet in Buffer
--   pushed    : scheduled in Buffer (buffer_ids holds one post id per channel)
--   published : past its slot time while pushed (Buffer publishes it)
--   skipped   : skip-post, a repo turned hidden/spam before posting, or too few safe repos
--   failed    : generation or push failed; retried at the next run until the slot is too close
--   missed    : the slot time passed without a successful push
-- Writes: about 3 posts/day × a few status updates, far below the D1 budget.
CREATE TABLE social_posts (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('daily', 'weekly')),
  slot_at      TEXT NOT NULL,                  -- ISO UTC publish time
  status       TEXT NOT NULL CHECK (status IN ('generated', 'pushed', 'published', 'skipped', 'failed', 'missed')),
  repos        TEXT NOT NULL DEFAULT '[]',     -- JSON [{ id, fullName }] in slide order
  caption      TEXT,
  copy_source  TEXT CHECK (copy_source IN ('ai', 'template')),
  slide_urls   TEXT NOT NULL DEFAULT '[]',     -- JSON [url], public PNGs on the `social` branch
  buffer_ids   TEXT NOT NULL DEFAULT '{}',     -- JSON { channelId: bufferPostId }
  error        TEXT,
  meta         TEXT,                           -- JSON: skipped candidates, fallback reason, ...
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX social_posts_slot ON social_posts (slot_at);
