-- Moderation + scheduling (maintenance before prompt 3).
--
-- repo_blocklist: manual moderation, one row per repo (`npm run hide|allow|unhide`).
--   action 'hide'  : excluded from rankings, pages, search, sitemaps, badges, OG images, exports
--                    and digests at the next build.
--   action 'allow' : overrides the automatic spam guard (a false positive stays visible).
-- Matched by lower-cased full name and, when known, by GitHub repo id (survives renames).
CREATE TABLE repo_blocklist (
  full_name   TEXT PRIMARY KEY,                -- lower-cased 'owner/name'
  repo_id     INTEGER,
  action      TEXT NOT NULL DEFAULT 'hide' CHECK (action IN ('hide', 'allow')),
  reason      TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'auto')),
  created_at  TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX repo_blocklist_repo_id ON repo_blocklist (repo_id);

-- The suspected malware lure that reached #1 on 2026-11-29 (exe-only releases, owner account
-- created 66 s before the repo, 8k stars in 4 days).
INSERT INTO repo_blocklist (full_name, repo_id, action, reason, source, created_at)
VALUES ('trustno1-coder/victory-nvidia', 1472451283, 'hide',
        'suspected malware lure: exe-only releases, owner account created 66 s before the repo, 8k stars in 4 days',
        'manual', '2026-11-29T13:00:00Z');

-- Evidence behind each spam verdict (score >= 6 hides, 4-5 = review), for review and the
-- prompt-3 admin page. is_spam stays the gate every query already uses.
ALTER TABLE repos ADD COLUMN spam_score INTEGER;
ALTER TABLE repos ADD COLUMN spam_reasons TEXT; -- JSON array of strings

-- One row per decision of the gitrepos-cron Worker that matters (dispatch, error, stale site).
-- Pruned after 14 days by rollup-and-prune.
CREATE TABLE dispatch_log (
  id        INTEGER PRIMARY KEY,
  ts        TEXT NOT NULL,
  workflow  TEXT NOT NULL,                     -- 'hourly.yml' | 'metadata.yml' | 'daily.yml' | '-'
  action    TEXT NOT NULL CHECK (action IN ('dispatched', 'skipped', 'error', 'stale')),
  detail    TEXT
);
CREATE INDEX dispatch_log_ts ON dispatch_log (ts);
