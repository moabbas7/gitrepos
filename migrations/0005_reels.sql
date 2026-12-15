-- Instagram reels journal (jobs/reels.ts). The producer's workbook is never written; all
-- publishing state lives here. One row per (reel folder, Buffer channel, mode): draft and live
-- entries are separate, and a row is inserted (as the lock) before any Buffer create call.
--   IN_FLIGHT    : create call about to be made / in progress
--   CHECK        : outcome unknown (timeout, crash, ambiguous reply); never retried, reconciled
--                  against Buffer's post list or resolved by Mir
--   DRY_RUN      : validated in dry-run mode (no Buffer calls)
--   DRAFTED      : Buffer draft created and verified (draft mode)
--   SCHEDULED    : scheduled in Buffer for automatic publishing (live mode)
--   PUBLISHED    : Buffer reports it sent
--   NEEDS_REVIEW : Buffer can't publish it automatically (or the result wasn't as expected)
--   FAILED       : Buffer definitely refused the create call (nothing created)
--   ERROR        : Buffer reports a publishing error after scheduling
--   SKIPPED      : no valid READY row for the slot by the cutoff (folder = 'none:<date>:<slot>'
--                  when there was no row at all)
CREATE TABLE reels_journal (
  folder          TEXT NOT NULL,
  channel_id      TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('dry-run', 'draft', 'live')),
  date_uk         TEXT NOT NULL,                 -- YYYY-MM-DD (the row's date_uk)
  slot            TEXT NOT NULL,                 -- morning | evening
  slot_at         TEXT,                          -- ISO UTC publish time (null for drafts)
  status          TEXT NOT NULL CHECK (status IN ('IN_FLIGHT', 'CHECK', 'DRY_RUN', 'DRAFTED', 'SCHEDULED', 'PUBLISHED', 'NEEDS_REVIEW', 'FAILED', 'ERROR', 'SKIPPED')),
  asset_id        TEXT,
  caption_sha256  TEXT,
  buffer_post_id  TEXT,
  repo_url        TEXT,
  title           TEXT,                          -- caption hook, for /latest
  thumbnail_url   TEXT,                          -- Buffer asset thumbnail, for /latest
  comment_keyword TEXT,
  note            TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (folder, channel_id, mode)
) WITHOUT ROWID;
CREATE INDEX reels_journal_slot ON reels_journal (date_uk, slot, mode);
