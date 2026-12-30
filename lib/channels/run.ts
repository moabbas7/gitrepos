/**
 * What goes to TikTok and YouTube, called after the Instagram step of each job (jobs/social.ts,
 * jobs/extras.ts, jobs/reels.ts) in its own job run. Reads the Instagram rows, never writes them.
 *   carousels, launch posts -> TikTok photo posts
 *   reels                   -> TikTok video (Buffer) + YouTube Short (YouTube API, ./shorts.ts)
 * Each returns the number of problems (the run then turns red).
 */
import { MAX_ATTEMPTS, type ChannelRow, type LaunchRow } from "@/lib/extras/store";
import { slotNow, slotsOn, type ReelsConfig } from "@/lib/reels/config";
import { slotRows } from "@/lib/reels/journal";
import { redact } from "@/lib/reels/redact";
import { check, type ReelsDeps } from "@/lib/reels/run";
import { cutoffAt, dueAt, ukDate } from "@/lib/reels/time";
import type { PostRow } from "@/lib/social/store";
import { CHANNEL_NAMES } from "./config";
import { channelText } from "./copy";
import { tiktokSlides } from "./media";
import { channelRow, liveChannels, removeFromChannels, rowId, sendToChannel, settleChannels, wantsPost, type ChannelDeps, type Content } from "./push";
import { sendShort } from "./shorts";

const MIN = 60_000;
/** Same margins as the Instagram posts. */
const CAROUSEL_AHEAD_MS = 10 * MIN;
const REEL_AHEAD_MS = 5 * MIN;

/** Published slides (public URLs) -> their PNG bytes. Throws if any isn't there. */
export type LoadSlides = (urls: string[]) => Promise<Buffer[]>;

export async function photoContent(d: Pick<ChannelDeps, "cfg">, p: { caption: string; title: string; slideUrls: string[]; launch: boolean }, load: LoadSlides): Promise<Content> {
  const { text, title } = channelText("tiktok", p.caption, { title: p.title, photos: true });
  return { text, title, media: { kind: "photos", jpgs: await tiktokSlides(await load(p.slideUrls), { launch: p.launch, max: d.cfg.tiktok.maxImages }) } };
}

/**
 * Carousels with a slot still ahead (within `leadMs`). Goes out even if Instagram's own push failed,
 * but never when the post was skipped or `recheck` finds a repo that may no longer be posted; one
 * already in Buffer is then removed. post-now carousels are Instagram only.
 */
export async function runCarouselChannels(d: ChannelDeps, posts: readonly PostRow[], o: { leadMs: number; recheck: (p: PostRow) => Promise<string | null>; load: LoadSlides }): Promise<number> {
  let bad = await settleChannels(d, ["daily", "weekly"]);
  for (const p of posts) {
    const t = Date.parse(p.slotAt) - d.now().getTime();
    if (t <= 0 || t > o.leadMs || p.meta.postNow) continue;
    try {
      const mine = await d.db.all<Pick<ChannelRow, "status">>("SELECT status FROM channel_posts WHERE post_id = ? AND status IN ('SCHEDULED', 'CHECK')", [p.id]);
      const wants = await wantsPost(d, p.id, "tiktok");
      const usable = ["generated", "pushed", "failed"].includes(p.status) && p.slideUrls.length > 0 && !!p.caption;
      if (!mine.length && !(wants && usable)) continue;
      const why = p.status === "skipped" ? (p.error ?? "the post was skipped") : usable ? await o.recheck(p) : null;
      if (why) {
        const done = await removeFromChannels(d.db, d.buffer?.client ?? null, p.id, why, d.now());
        d.report(`- \`${p.id}\`: ${done.length ? done.join(", ") : "not posted"} (${why})`);
        continue;
      }
      if (!wants || !usable) continue;
      const r = await sendToChannel(d, {
        postId: p.id,
        kind: p.kind,
        channel: "tiktok",
        slotAt: new Date(p.slotAt),
        minAheadMs: CAROUSEL_AHEAD_MS,
        build: () => photoContent(d, { caption: p.caption!, title: String(p.meta.title ?? ""), slideUrls: p.slideUrls, launch: false }, o.load),
      });
      if (!r.ok) bad++;
    } catch (e) {
      bad++;
      d.report(`- \`${p.id}\`: ${redact(e).slice(0, 300)}`);
    }
  }
  return bad;
}

/**
 * Launch posts are built and scheduled in the same run, so this picks up the one just prepared. A
 * retry can come an hour later, so `recheck` looks at the related repos again before sending.
 */
export async function runLaunchChannels(d: ChannelDeps, load: LoadSlides, recheck: (repos: PostRow["repos"]) => Promise<string | null>): Promise<number> {
  let bad = await settleChannels(d, ["launch"]);
  if (d.cfg.tiktok.mode !== "live") return bad;
  const rows = await d.db.all<LaunchRow>("SELECT * FROM launch_posts WHERE mode = 'live' AND slot_at > ? AND status NOT IN ('PREPARING', 'DRY_RUN') AND caption IS NOT NULL AND slide_urls <> '[]' ORDER BY slot_at", [d.now().toISOString()]);
  for (const l of rows) {
    try {
      if (!(await wantsPost(d, l.id, "tiktok"))) continue;
      const repos = JSON.parse(l.repos) as PostRow["repos"];
      const why = repos.length ? await recheck(repos) : null;
      if (why) {
        d.report(`- \`${l.id}\`: not posted to TikTok (${why})`);
        continue;
      }
      const r = await sendToChannel(d, {
        postId: l.id,
        kind: "launch",
        channel: "tiktok",
        slotAt: new Date(l.slot_at),
        minAheadMs: CAROUSEL_AHEAD_MS,
        build: () => photoContent(d, { caption: l.caption!, title: l.title, slideUrls: JSON.parse(l.slide_urls) as string[], launch: true }, load),
      });
      if (!r.ok) bad++;
    } catch (e) {
      bad++;
      d.report(`- \`${l.id}\`: ${redact(e).slice(0, 300)}`);
    }
  }
  return bad;
}

/**
 * The reel of the slot whose pickup window is open (morning or evening), in the same window as
 * Instagram's. The reel is read from Drive again, so it doesn't depend on how Instagram's upload went,
 * only on the reel having been there by the cutoff. TikTok goes through Buffer, the YouTube Short is
 * uploaded with the YouTube API (at most cfg.youtube.maxPerUkDay a UK day).
 */
export async function runReelChannels(d: ChannelDeps, cfg: ReelsConfig, drive: ReelsDeps["drive"]): Promise<number> {
  let bad = await settleChannels(d, ["reel"]);
  const now = d.now();
  const live = liveChannels(d.cfg);
  const slot = slotNow(cfg, now);
  if (!live.length || !slot) return bad;
  const dateUk = ukDate(now);
  const slotAt = dueAt(dateUk, slot);
  // An Instagram row with a caption hash means the reel was found and accepted in time, whatever
  // happened next. A row without one: nothing by the cutoff, blocked, or found too late.
  const ig = await slotRows(d.db, dateUk, slot.slot, "live");
  const accepted = ig.find((r) => r.captionSha256);
  if (!accepted && (ig.length > 0 || now >= cutoffAt(dateUk, slot))) {
    d.report(`No reel was accepted for ${dateUk} ${slot.slot} by the ${slot.window.cutoff} cutoff: nothing to post.`);
    return bad;
  }
  // One reel per slot per channel, even if the log's folder changes between two runs.
  const mine = await d.db.all<Pick<ChannelRow, "post_id" | "channel">>("SELECT post_id, channel FROM channel_posts WHERE kind = 'reel' AND slot_at = ? AND mode = 'live'", [slotAt.toISOString()]);
  const open: typeof live = [];
  for (const n of live) {
    const row = mine.find((r) => r.channel === n);
    if (!row || (await wantsPost(d, row.post_id, n))) open.push(n);
  }
  if (!open.length) return bad;

  const c = await check({ drive }, { dateUk, slot: slot.slot });
  if (c.kind === "blocked") {
    d.report(`**Stopped:** ${redact(c.reason)}`);
    return bad + 1;
  }
  if (c.kind !== "ok") {
    d.report(`No READY ${slot.slot} reel yet.`);
    return bad;
  }
  if (accepted && accepted.folder !== c.row.folder) {
    d.report(`**Stopped:** the log now has ${c.row.folder}, but Instagram's ${slot.slot} reel today is ${accepted.folder}.`);
    return bad + 1;
  }
  for (const channel of open) {
    try {
      if (mine.some((r) => r.channel === channel && r.post_id !== c.row.folder)) {
        d.report(`- ${channel}: another reel was already prepared for ${dateUk} ${slot.slot}`);
        bad++;
        continue;
      }
      const build = async () => reelContent(channel, c);
      const r =
        channel === "youtube"
          ? await sendShort(d, { postId: c.row.folder, slotAt, minAheadMs: REEL_AHEAD_MS, build })
          : await sendToChannel(d, { postId: c.row.folder, kind: "reel", channel, slotAt, minAheadMs: REEL_AHEAD_MS, build });
      if (!r.ok) bad++;
    } catch (e) {
      bad++;
      d.report(`- \`${rowId(c.row.folder, channel)}\`: ${redact(e).slice(0, 300)}`);
    }
  }
  return bad;
}

/** Statuses of a YouTube row whose Short never went out, so a catch-up may send it. */
const MISSED = ["FAILED", "ERROR", "SKIPPED"];

/**
 * One catch-up upload, public at once, for each of today's (UK) reels whose slot has passed and whose
 * Short never reached YouTube (e.g. when Buffer refused it). Run by hand (reels workflow, "YouTube
 * catch-up"). Only for a reel Instagram accepted and scheduled, whose YouTube row has no video, isn't
 * open, wasn't taken back on purpose, and had no catch-up before: at most one per reel, ever.
 */
export async function catchUpShorts(d: ChannelDeps, cfg: ReelsConfig, drive: ReelsDeps["drive"]): Promise<number> {
  if (d.cfg.youtube.mode !== "live") {
    d.report("YouTube catch-up: the channel is not live, nothing sent.");
    return 0;
  }
  const now = d.now();
  const dateUk = ukDate(now);
  let bad = 0;
  let any = false;
  for (const slot of slotsOn(cfg, dateUk)) {
    const slotAt = dueAt(dateUk, slot);
    if (slotAt > now) continue;
    const ig = (await slotRows(d.db, dateUk, slot.slot, "live")).find((r) => r.captionSha256 && ["SCHEDULED", "PUBLISHED"].includes(r.status));
    if (!ig) continue;
    const label = `\`${ig.folder}\` youtube catch-up`;
    const row = await channelRow(d.db, ig.folder, "youtube");
    const why = !row
      ? null
      : row.youtube_id
        ? `already on YouTube (${row.youtube_id})`
        : !MISSED.includes(row.status)
          ? `its row is ${row.status}`
          : (row.note ?? "").startsWith("removed:")
            ? "it was taken back on purpose"
            : (row.note ?? "").startsWith("catch-up")
              ? `it had its catch-up already (${row.note})`
              : null;
    if (why) {
      d.report(`- ${label}: not sent, ${why}`);
      continue;
    }
    any = true;
    // Make the row claimable for exactly one more try: no automatic retry after this one.
    if (row && !(await d.db.run("UPDATE channel_posts SET status = 'FAILED', attempts = ?, note = 'catch-up', updated_at = ? WHERE id = ? AND mode = 'live' AND status = ? AND updated_at = ?", [MAX_ATTEMPTS - 1, now.toISOString(), row.id, row.status, row.updated_at])).changes) {
      d.report(`- ${label}: another run changed the row, not sent`);
      continue;
    }
    try {
      const c = await check({ drive }, { folder: ig.folder });
      if (c.kind !== "ok") throw new Error(c.kind === "blocked" ? c.reason : `${ig.folder} is not in the log any more`);
      const r = await sendShort(d, { postId: ig.folder, slotAt, minAheadMs: 0, publishNow: true, build: async () => reelContent("youtube", c) });
      if (!r.ok) bad++;
    } catch (e) {
      bad++;
      const note = `catch-up: ${redact(e).slice(0, 300)}`;
      await d.db.run("UPDATE channel_posts SET status = 'FAILED', attempts = ?, note = ?, updated_at = ? WHERE id = ? AND mode = 'live' AND status IN ('FAILED', 'PREPARING')", [MAX_ATTEMPTS, note, d.now().toISOString(), rowId(ig.folder, "youtube")]);
      d.report(`- ${label}: ${note}`);
    }
  }
  if (!any) d.report(`YouTube catch-up: nothing to send for ${dateUk}.`);
  return bad;
}

export function reelContent(channel: (typeof CHANNEL_NAMES)[number], c: Extract<Awaited<ReturnType<typeof check>>, { kind: "ok" }>): Content {
  return { ...channelText(channel, c.caption, { keyword: c.row.comment_keyword || null }), media: { kind: "video", bytes: c.files.video, name: c.files.videoName, durationSec: c.mp4.durationSec } };
}

/** "tiktok live, youtube draft" for the run summary. */
export const modesLine = (d: Pick<ChannelDeps, "cfg">) => CHANNEL_NAMES.map((n) => `${n} **${d.cfg[n].mode}**`).join(", ");

