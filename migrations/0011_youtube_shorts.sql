-- YouTube Shorts are uploaded straight to the channel with the YouTube Data API (lib/channels/shorts.ts),
-- no longer through Buffer, whose free plan stopped publishing to YouTube (Dec 2026). TikTok rows,
-- and YouTube rows from before, stay 'buffer'.
--   via        : 'buffer' (buffer_post_id) | 'youtube' (youtube_id)
--   youtube_id : the Short's video id once YouTube has given one; link is https://www.youtube.com/shorts/<id>
-- A YouTube refusal that won't change on retry is stored as ERROR with a note starting "refused".
ALTER TABLE channel_posts ADD COLUMN via TEXT NOT NULL DEFAULT 'buffer';
ALTER TABLE channel_posts ADD COLUMN youtube_id TEXT;
