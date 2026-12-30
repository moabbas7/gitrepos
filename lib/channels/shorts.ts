/**
 * YouTube Shorts, uploaded straight to the channel with the YouTube Data API (lib/longform/youtube.ts,
 * the long-form video's keys), not through Buffer: Buffer's free plan stopped publishing to YouTube
 * (Dec 2026). One channel_posts row per reel (via 'youtube'), at most one upload per row:
 *
 *   claimed (PREPARING) -> content, channel and daily cap checked -> looked for by its tag ->
 *   IN_FLIGHT -> one resumable upload, private with publishAt = the slot (YouTube makes it public on
 *   time) -> read back -> SCHEDULED, and PUBLISHED once YouTube has it public.
 *
 * An upload whose answer was lost becomes CHECK and is only ever looked for by its tag, never sent
 * again. A refusal that won't change on retry (a 4xx, keys of another channel, a video that isn't a
 * Short) is ERROR: recorded once, alerted once by the Worker, never retried. Our scopes can't edit or
 * delete a video, so anything wrong afterwards is reported, not fixed.
 */
import type { Db } from "@/lib/db/types";
import { claimExtra, getExtra, reclaimable, STALE_MS, updateExtra, type ChannelRow, type ExtrasStatus } from "@/lib/extras/store";
import type { InsertBody } from "@/lib/longform/meta";
import { stateProblem } from "@/lib/longform/publish";
import { YoutubeError, type VideoState, type Youtube } from "@/lib/longform/youtube";
import { redact } from "@/lib/reels/redact";
import { ukDay } from "@/lib/social/schedule";
import type { ChannelsConfig } from "./config";
import { TEXT_MAX, TITLE_MAX } from "./copy";
import type { Content, SendResult } from "./push";

const TABLE = "channel_posts";
/** YouTube only treats videos up to 3 minutes as Shorts. */
export const SHORT_MAX_SEC = 180;
/** Still not public this long after its time: given up on (the Worker has alerted long before). */
const GIVE_UP_MS = 2 * 3_600_000;

export type ShortsYoutube = Pick<Youtube, "checkChannel" | "findByTag" | "upload" | "videos">;

export interface ShortsDeps {
  db: Db;
  now: () => Date;
  cfg: ChannelsConfig;
  /** Null when the keys are not set. */
  youtube?: ShortsYoutube | null;
  report: (line: string) => void;
}

export interface ShortPost {
  postId: string;
  /** The reel's slot: the row's slot_at, and the publish time unless `publishNow`. */
  slotAt: Date;
  /** Don't upload closer than this to the slot (ignored with `publishNow`). */
  minAheadMs: number;
  /** Only called once the row is claimed. */
  build: () => Promise<Content>;
  /** Catch-up: public at once instead of at the slot; notes start with "catch-up". */
  publishNow?: boolean;
}

/** The tag that finds the reel's Short among the channel's uploads. */
export const shortTag = (postId: string) => `gitrepos-${postId}-short`;
export const shortLink = (id: string) => `https://www.youtube.com/shorts/${id}`;
const rowId = (postId: string) => `${postId}:youtube`;
const msg = (e: unknown) => redact((e as Error)?.message ?? e).slice(0, 300);

/** A problem that won't go away by trying again. */
export class Refusal extends Error {}

/** An HTTP answer that won't change on retry: any 4xx but timeout and rate limit. */
export const isRefusalStatus = (status: number | undefined) => status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;

/** Errors from our own checks (wrong channel, no channel) carry no status: they don't change either. */
export const isRefusal = (e: unknown) => e instanceof Refusal || (e instanceof YoutubeError && (e.status === undefined || isRefusalStatus(e.status)));

/** Why this content can't be a Short, or null. */
export function shortProblem(c: Content): string | null {
  if (c.media.kind !== "video") return "YouTube only takes videos";
  if (c.media.durationSec !== null && c.media.durationSec > SHORT_MAX_SEC) return `the video is ${Math.round(c.media.durationSec)} s (a Short is at most ${SHORT_MAX_SEC} s)`;
  if (!c.title.trim() || c.title.length > TITLE_MAX.youtube) return `the title must be 1-${TITLE_MAX.youtube} characters (it is ${c.title.length})`;
  const bytes = Buffer.byteLength(c.text);
  if (bytes > TEXT_MAX.youtube) return `the description is ${bytes} bytes (YouTube allows ${TEXT_MAX.youtube})`;
  return null;
}

/** videos.insert body: private with publishAt (YouTube publishes it then), or public at once. */
export function shortBody(c: Pick<Content, "title" | "text">, o: { tag: string; categoryId: string; publishAt: Date | null }): InsertBody {
  return {
    snippet: { title: c.title, description: c.text, tags: [o.tag], categoryId: o.categoryId, defaultLanguage: "en", defaultAudioLanguage: "en" },
    status: {
      privacyStatus: o.publishAt ? "private" : "public",
      ...(o.publishAt ? { publishAt: o.publishAt.toISOString() } : {}),
      selfDeclaredMadeForKids: false,
      containsSyntheticMedia: false,
      embeddable: true,
      license: "youtube",
    },
    paidProductPlacementDetails: { hasPaidProductPlacement: false },
  };
}

/** The row's status for a Short as YouTube has it now. `publishAt`: when it should be public. */
export function shortState(v: VideoState, publishAt: Date, now: Date): { status: ExtrasStatus; note: string | null } {
  const problem = stateProblem(v, { mode: "live", publish_at: publishAt.toISOString() }, now);
  const gone = ["failed", "rejected", "deleted"].includes(v.uploadStatus) || v.processing === "failed" || v.processing === "terminated";
  if (gone) return { status: "ERROR", note: problem };
  if (v.privacy === "public") return { status: "PUBLISHED", note: null };
  const late = now.getTime() - publishAt.getTime();
  if (late > GIVE_UP_MS) return { status: "ERROR", note: problem };
  // Before its time, a dropped or different publish time: our scope can't change it.
  if (problem && late < 0) return { status: "NEEDS_REVIEW", note: problem };
  return { status: "SCHEDULED", note: problem };
}

/** Shorts already on YouTube, or on their way, for this UK day (rows other than `exceptId`). */
export async function shortsOnDay(db: Db, dateUk: string, exceptId: string): Promise<number> {
  const r = await db.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${TABLE} WHERE channel = 'youtube' AND mode = 'live' AND date_uk = ? AND id <> ? AND (youtube_id IS NOT NULL OR status IN ('IN_FLIGHT', 'CHECK', 'SCHEDULED', 'PUBLISHED'))`,
    [dateUk, exceptId],
  );
  return r?.n ?? 0;
}

const GOOD: readonly ExtrasStatus[] = ["PREPARING", "IN_FLIGHT", "SCHEDULED", "PUBLISHED", "SKIPPED"];

export async function sendShort(d: ShortsDeps, post: ShortPost): Promise<SendResult> {
  if (d.cfg.youtube.mode !== "live") return { status: "not live", ok: true };
  const now = d.now();
  const key = { id: rowId(post.postId), mode: "live" as const };
  const label = `\`${post.postId}\` youtube`;
  const tag = shortTag(post.postId);
  const publishAt = post.publishNow ? null : post.slotAt;
  const prefix = (note: string | null) => (post.publishNow ? `catch-up: ${note ?? "published at once"}` : note);
  const done = (status: ExtrasStatus | SendResult["status"], note: string | null, ok: boolean): SendResult => {
    d.report(`- ${label}: **${status}**${note ? `: ${note}` : ""}`);
    return { status, ok };
  };

  const old = await getExtra<ChannelRow>(d.db, TABLE, key.id, "live");
  if (old && !reclaimable(old, now)) return done(old.status, old.note, GOOD.includes(old.status));
  if (publishAt && publishAt.getTime() - now.getTime() < post.minAheadMs) {
    d.report(`- ${label}: too close to its slot, not uploaded${old?.note ? ` (last try: ${old.note})` : ""}`);
    return { status: "too late", ok: !old };
  }
  const dateUk = ukDay(publishAt ?? now);
  const claimed = await claimExtra(d.db, TABLE, { ...key, post_id: post.postId, channel: "youtube", kind: "reel", date_uk: dateUk, slot_at: post.slotAt.toISOString(), buffer_post_id: null, via: "youtube" }, now);
  if (!claimed) return { status: "claimed elsewhere", ok: true };

  const finish = async (status: ExtrasStatus, note: string | null, extra: { youtube_id?: string; link?: string } = {}): Promise<SendResult> => {
    const n = prefix(note ? redact(note) : null);
    await updateExtra(d.db, TABLE, key, { status, note: n, ...extra }, d.now());
    return done(status, n, status === "SCHEDULED" || status === "PUBLISHED");
  };
  const refused = (why: string) => finish("ERROR", `refused, not retried: ${why}`);

  let body: InsertBody;
  let video: Buffer;
  try {
    // Missing secrets don't appear between two runs of a pickup window either.
    if (!d.youtube) throw new Refusal("the YouTube keys are not set (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN)");
    const c = await post.build();
    const problem = shortProblem(c);
    if (problem) throw new Refusal(problem);
    if (c.media.kind !== "video") throw new Refusal("YouTube only takes videos");
    video = c.media.bytes;
    await updateExtra(d.db, TABLE, key, { title: c.title, caption: c.text, media: 1 }, d.now());
    await d.youtube.checkChannel(d.cfg.youtube.handle);
    const there = await d.youtube.findByTag(tag);
    if (there) {
      const s = shortState(there, publishAt ?? now, d.now());
      return finish(s.status, `already on YouTube, not uploaded again${s.note ? `. ${s.note}` : ""}`, { youtube_id: there.id, link: shortLink(there.id) });
    }
    const max = d.cfg.youtube.maxPerUkDay;
    const n = await shortsOnDay(d.db, dateUk, key.id);
    if (n >= max) return finish("SKIPPED", `${n} Shorts already on ${dateUk} (at most ${max} per UK day)`);
    body = shortBody(c, { tag, categoryId: d.cfg.youtube.categoryId, publishAt });
  } catch (e) {
    // Nothing was uploaded: retried by the next run while there is time, unless it won't change.
    return isRefusal(e) ? refused(msg(e)) : finish("FAILED", msg(e));
  }

  await updateExtra(d.db, TABLE, key, { status: "IN_FLIGHT" }, d.now());
  const r = await d.youtube.upload(body, video.length, async (from, to) => video.subarray(from, to), { notify: true });
  if (r.kind === "failed") return isRefusalStatus(r.status) ? refused(msg(r.message)) : finish("FAILED", msg(r.message));
  if (r.kind === "unclear") return finish("CHECK", `${msg(r.message)}; it will be looked for on the channel, never uploaded again`);
  const link = shortLink(r.id);
  await updateExtra(d.db, TABLE, key, { status: "SCHEDULED", youtube_id: r.id, link }, d.now());
  try {
    const [v] = await d.youtube.videos([r.id]);
    if (!v) throw new Error("YouTube doesn't list the video yet");
    d.report(`- ${label}: read back: ${v.privacy}, publish time ${v.publishAt ?? "none"}, ${v.processing ?? v.uploadStatus}`);
    const s = shortState(v, publishAt ?? now, d.now());
    return finish(s.status, s.note ? `${link}. ${s.note}` : link);
  } catch (e) {
    d.report(`- ${label}: could not be read back yet: ${msg(e)}`);
    return finish("SCHEDULED", link);
  }
}

/**
 * One look at an open Short (SCHEDULED, CHECK, or an IN_FLIGHT whose run died). Null: nothing to
 * change yet. Throws if YouTube can't be asked.
 */
export async function followShort(d: ShortsDeps, row: ChannelRow): Promise<{ status: ExtrasStatus; note: string | null; youtube_id?: string; link?: string } | null> {
  const now = d.now();
  if (row.status === "IN_FLIGHT" && now.getTime() - Date.parse(row.updated_at) < STALE_MS) return null;
  if (!d.youtube) throw new Error("the YouTube keys are not set");
  const v = row.youtube_id ? ((await d.youtube.videos([row.youtube_id]))[0] ?? null) : await d.youtube.findByTag(shortTag(row.post_id));
  if (!v) {
    if (row.youtube_id) return { status: "ERROR", note: "the Short is no longer on YouTube" };
    return { status: "CHECK", note: "it is unclear if the upload arrived, and no such video is on the channel: look in YouTube Studio (never uploaded again)" };
  }
  // A catch-up went public at once: its row keeps the reel's slot, which has passed.
  const s = shortState(v, new Date(row.slot_at), now);
  const note = (row.note ?? "").startsWith("catch-up") ? `catch-up: ${s.note ?? "published at once"}` : s.note;
  return { status: s.status, note, youtube_id: v.id, link: shortLink(v.id) };
}
