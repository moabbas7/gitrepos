-- Launch posts and the daily promo Story (jobs/extras.ts). Dry-run and live rows are separate (mode
-- is part of every key), so a dry run never blocks the live post. A row is written before anything is
-- sent to Buffer:
--   PREPARING    : claimed, nothing sent (a crash here is safe to retry)
--   IN_FLIGHT    : create call about to be made / in progress
--   CHECK        : outcome of the create call unknown; never repeated, only reconciled with Buffer
--   DRY_RUN      : built in dry-run mode (no Buffer calls)
--   SCHEDULED    : in Buffer for automatic publishing, read back
--   PUBLISHED    : Buffer reports it sent
--   FAILED       : nothing was created in Buffer (may be retried)
--   NEEDS_REVIEW : Buffer wouldn't publish it as asked, so it was deleted; not retried
--   ERROR        : Buffer reports a publishing error, or it wasn't sent

-- Feed items already judged, so each is judged once per mode.
CREATE TABLE launch_items (
  url          TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('dry-run', 'live')),
  source       TEXT NOT NULL,
  title        TEXT NOT NULL,
  published_at TEXT NOT NULL,
  verdict      TEXT NOT NULL CHECK (verdict IN ('launch', 'no', 'duplicate')),
  reason       TEXT,
  company      TEXT,
  product      TEXT,
  kind         TEXT,                             -- model | product | feature
  created_at   TEXT NOT NULL,
  PRIMARY KEY (url, mode)
) WITHOUT ROWID;

CREATE TABLE launch_posts (
  id             TEXT NOT NULL,                  -- launch-2026-12-22-voyager
  mode           TEXT NOT NULL CHECK (mode IN ('dry-run', 'live')),
  date_uk        TEXT NOT NULL,
  slot_at        TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('PREPARING', 'IN_FLIGHT', 'CHECK', 'DRY_RUN', 'SCHEDULED', 'PUBLISHED', 'FAILED', 'NEEDS_REVIEW', 'ERROR')),
  launch_key     TEXT NOT NULL,                  -- company:product, one post per launch
  company        TEXT NOT NULL,
  product        TEXT NOT NULL,
  title          TEXT NOT NULL,
  source_url     TEXT NOT NULL,
  source_label   TEXT NOT NULL,
  caption        TEXT,
  repos          TEXT NOT NULL DEFAULT '[]',     -- [{id, fullName}]
  slide_urls     TEXT NOT NULL DEFAULT '[]',
  buffer_post_id TEXT,
  link           TEXT,                           -- Instagram link once published
  note           TEXT,
  attempts       INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (id, mode)
) WITHOUT ROWID;
CREATE UNIQUE INDEX launch_posts_key ON launch_posts (mode, launch_key);
CREATE UNIQUE INDEX launch_posts_day ON launch_posts (mode, date_uk) WHERE status <> 'FAILED';

CREATE TABLE promo_stories (
  id             TEXT NOT NULL,                  -- story-2026-12-22
  mode           TEXT NOT NULL CHECK (mode IN ('dry-run', 'live')),
  date_uk        TEXT NOT NULL,
  slot_at        TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('PREPARING', 'IN_FLIGHT', 'CHECK', 'DRY_RUN', 'SCHEDULED', 'PUBLISHED', 'FAILED', 'NEEDS_REVIEW', 'ERROR')),
  variant        INTEGER NOT NULL,
  slide_urls     TEXT NOT NULL DEFAULT '[]',
  buffer_post_id TEXT,
  link           TEXT,
  note           TEXT,
  attempts       INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (id, mode)
) WITHOUT ROWID;
