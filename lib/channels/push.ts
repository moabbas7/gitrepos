/**
 * Sends one post to TikTok or YouTube through Buffer, at most once per (post, channel), and follows
 * it up. Never touches an Instagram post or its rows, and never throws for a problem with one
 * channel: the row and the report say what happened.
 *
 * Same life cycle as launch posts (lib/extras/push.ts): row claimed -> media uploaded -> IN_FLIGHT ->
 * one create call -> read back -> SCHEDULED, or deleted and NEEDS_REVIEW if Buffer wouldn't publish
 * it automatically, on time and as asked.
 */
import type { Db } from "@/lib/db/types";
import { createOnce, settleRow, type PostCheck } from "@/lib/extras/push";
import { claimExtra, getExtra, openExtras, reclaimable, updateExtra, type ChannelRow, type ExtrasStatus } from "@/lib/extras/store";
import type { ReelBuffer } from "@/lib/reels/buffer-video";
import { redact } from "@/lib/reels/redact";
import { BufferError, verifyPost, type Asset, type BufferPost } from "@/lib/social/buffer";
import { ukDay } from "@/lib/social/schedule";
import { CHANNEL_NAMES, type ChannelName, type ChannelsConfig } from "./config";
import { channelProblem, organisationChannels, pickChannel, type FoundChannel } from "./resolve";

export type ChannelKind = ChannelRow["kind"];
const TABLE = "channel_posts";
const DAY = 86_400_000;
/** YouTube only treats videos up to 3 minutes as Shorts. */
const SHORT_MAX_SEC = 180;
/** Buffer needs a moment to pick a new post up. */
const MIN_AFTER_UPLOAD_MS = 3 * 60_000;

export interface ChannelDeps {
  db: Db;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Null when the run may not send (dry run) or has no key. */
  buffer: ReelBuffer | null;
  cfg: ChannelsConfig;
  /** The channel in Buffer (looked up once per run); throws unless there is exactly one match. */
  find: (name: ChannelName) => Promise<FoundChannel>;
  report: (line: string) => void;
  /** Posts on the YouTube channel that aren't Shorts sent through Buffer (long-form uploads). */
  notShort?: (p: BufferPost) => boolean;
}

/** `find` for a run: the organisation's channels are read once, on first use. */
export function channelFinder(buffer: ReelBuffer | null, cfg: ChannelsConfig, instagramId: string): ChannelDeps["find"] {
  let all: Promise<FoundChannel[]> | null = null;
  return async (name) => {
    if (!buffer) throw new Error("BUFFER_API_KEY is not set");
    all ??= organisationChannels(buffer.client, instagramId);
    try {
      return pickChannel(await all, name, cfg[name]);
    } catch (e) {
      if (e instanceof BufferError) all = null; // couldn't be read: the next channel may try again
      throw e;
    }
  };
}

export type Media = { kind: "photos"; jpgs: Buffer[] } | { kind: "video"; bytes: Buffer; name: string; durationSec: number | null };

export interface Content {
  text: string;
  title: string;
  media: Media;
}

export interface ChannelPost {
  postId: string;
  kind: ChannelKind;
  channel: ChannelName;
  slotAt: Date;
  /** Don't create it closer than this to its slot. */
  minAheadMs: number;
  /** Only called once the row is claimed. */
  build: () => Promise<Content>;
}

export const rowId = (postId: string, channel: ChannelName) => `${postId}:${channel}`;
const msg = (e: unknown) => redact(e).slice(0, 300);
export const channelRow = (db: Db, postId: string, channel: ChannelName) => getExtra<ChannelRow>(db, TABLE, rowId(postId, channel), "live");

// ---------------------------------------------------------------------------
// Buffer
// ---------------------------------------------------------------------------

/** The createPost input. dueAt null = draft. */
export function channelInput(ch: Pick<FoundChannel, "id">, channel: ChannelName, c: { text: string; title: string; kind: Media["kind"]; assetIds: string[] }, dueAt: Date | null, cfg: ChannelsConfig): Record<string, unknown> {
  const metadata =
    channel === "youtube"
      ? { youtube: { type: "short", title: c.title, categoryId: cfg.youtube.categoryId, privacy: "public", madeForKids: false } }
      : c.kind === "photos" && c.title
        ? { tiktok: { title: c.title } }
        : null;
  return {
    channelId: ch.id,
    text: c.text,
    schedulingType: "automatic",
    needsApproval: false,
    ...(dueAt ? { mode: "customScheduled", dueAt: dueAt.toISOString() } : { mode: "addToQueue", saveToDraft: true }),
    assets: c.assetIds.map((id) => (c.kind === "video" ? { video: { id } } : { image: { id } })),
    ...(metadata ? { metadata } : {}),
  };
}

/** Read-back: state, automatic publishing, time and media; for YouTube also a public Short with our title. */
export function channelCheck(buffer: ReelBuffer, channel: ChannelName, want: { dueAt: Date | null; media: number; title: string | null }): PostCheck {
  return async (p) => {
    const basic = verifyPost(p, { dueAt: want.dueAt, assets: want.media });
    if (basic || channel !== "youtube") return basic;
    const r = await buffer.client.gql<{ post: { metadata: { type?: string; privacy?: string | null; title?: string | null } | null } | null }>(
      "query($input: PostInput!) { post(input: $input) { id metadata { __typename ... on YoutubePostMetadata { type privacy title } } } }",
      { input: { id: p.id } },
    );
    const m = r.post?.metadata;
    const wrong: string[] = [];
    if (m?.type !== "short") wrong.push(`type is ${m?.type ?? "unknown"}, not short`);
    if (m?.privacy !== "public") wrong.push(`privacy is ${m?.privacy ?? "unknown"}, not public`);
    if ((m?.title ?? "") !== (want.title ?? "")) wrong.push("the title is not as sent");
    return wrong.length ? `Buffer post ${p.id} is not as asked: ${wrong.join(", ")}` : null;
  };
}

/**
 * Would one more post at `due` put more than `max` posts inside any 24 hours? The window is strictly
 * under 24 h: posts exactly a day apart (the daily 20:42 rhythm) never count together.
 */
export function exceedsDailyMax(times: readonly number[], due: number, max: number): boolean {
  const all = [...times, due];
  return all.some((start) => start <= due && due - start < DAY && all.filter((t) => t >= start && t - start < DAY).length > max);
}

export interface LimitOptions {
  /** Posts on the channel that are not Buffer Shorts (e.g. long-form videos uploaded through the YouTube API). */
  ignore?: (p: BufferPost) => boolean;
  /** Notes for the run log (e.g. a limit reading from Buffer that was not usable). */
  report?: (line: string) => void;
}

/** Long-form videos (uploaded with the YouTube API, not through Buffer) never count as Shorts. */
export function longformFilter(youtubeIds: readonly string[]): (p: BufferPost) => boolean {
  const ids = youtubeIds.filter((x) => x.length >= 6);
  return (p) => ids.some((id) => (p.externalLink ?? "").includes(id) || (p.text ?? "").includes(id));
}

/** longformFilter from the long-form journal; matches nothing if the table can't be read. */
export async function longformUploads(db: Db): Promise<(p: BufferPost) => boolean> {
  try {
    const rows = await db.all<{ youtube_id: string }>("SELECT DISTINCT youtube_id FROM longform_videos WHERE youtube_id IS NOT NULL");
    return longformFilter(rows.map((r) => r.youtube_id));
  } catch {
    return () => false;
  }
}

const at = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";

/** Why a post at `dueAt` would break the channel's daily limit, or null. Throws if Buffer can't be asked. */
export async function limitProblem(buffer: ReelBuffer, ch: FoundChannel, channel: ChannelName, dueAt: Date, cfg: ChannelsConfig, o: LimitOptions = {}): Promise<string | null> {
  if (channel === "youtube") {
    // Everything Buffer has on the channel counts, also Shorts added in Buffer by hand; long-form
    // uploads (o.ignore) don't.
    const near = (
      await buffer.listPosts(ch.organizationId, ch.id, {
        status: ["scheduled", "sending", "sent"],
        dueAt: { start: new Date(dueAt.getTime() - DAY).toISOString(), end: new Date(dueAt.getTime() + DAY).toISOString() },
      })
    ).filter((p) => !o.ignore?.(p));
    const counted = near.map((p) => ({ id: p.id, t: Date.parse(p.dueAt ?? "") })).filter((x) => Number.isFinite(x.t));
    if (exceedsDailyMax(counted.map((x) => x.t), dueAt.getTime(), cfg.youtube.maxPer24h)) {
      const inside = counted.filter((x) => Math.abs(x.t - dueAt.getTime()) < DAY);
      return `${cfg.youtube.maxPer24h} Shorts already within 24 h of this one (limit ${cfg.youtube.maxPer24h} per 24 h): ${inside.map((x) => `${x.id} at ${at(x.t)}`).join(", ")}`;
    }
  }
  const r = await buffer.client.gql<{ dailyPostingLimits: { channelId: string; isAtLimit: boolean; limit: number | null; scheduled: number; sent: number }[] }>(
    "query($input: DailyPostingLimitsInput!) { dailyPostingLimits(input: $input) { channelId isAtLimit limit scheduled sent } }",
    { input: { channelIds: [ch.id], date: dueAt.toISOString() } },
  );
  const l = r.dailyPostingLimits.find((x) => x.channelId === ch.id);
  if (!l) throw new Error(`Buffer gave no posting limit for the ${channel} channel`);
  // Only a real number counts: Buffer has answered "at limit" with limit 0 and nothing used (Dec 2026).
  if (!l.isAtLimit) return null;
  if (!l.limit || l.limit <= 0 || l.sent + l.scheduled < l.limit) {
    o.report?.(`- ${channel}: Buffer gave no usable daily limit (isAtLimit with ${l.sent} sent + ${l.scheduled} scheduled, limit ${l.limit}); counted ourselves`);
    return null;
  }
  return `Buffer's daily limit is reached (${l.sent} sent + ${l.scheduled} scheduled, limit ${l.limit})`;
}

/** Buffer refused a create call because of a posting limit (not, say, a title-length limit). */
export const isLimitRefusal = (note: string | null) => /refused/i.test(note ?? "") && /(posting|daily|post|shorts?|upload)s? limit|limit (is |was )?reached|reached (the |your |its )?(daily )?(posting )?limit|too many (posts|shorts|uploads)/i.test(note ?? "");

/** Waits until every asset is ready, asking about all of them at once. */
async function waitAll(buffer: ReelBuffer, organizationId: string, assets: readonly Asset[], sleep: ChannelDeps["sleep"], maxWaitMs = 480_000): Promise<void> {
  const status = new Map(assets.map((a) => [a.id, a.status]));
  let wait = 5_000;
  for (let waited = 0; ; ) {
    const bad = [...status].find(([, s]) => s === "failed");
    if (bad) throw new Error(`Buffer could not process the media (asset ${bad[0]} failed)`);
    const open = [...status].filter(([, s]) => s !== "ready").map(([id]) => id);
    if (!open.length) return;
    if (waited >= maxWaitMs) throw new Error(`Buffer is still processing ${open.length} file(s) after ${Math.round(waited / 1000)} s`);
    await sleep(wait);
    waited += wait;
    wait = Math.min(wait * 2, 60_000);
    const r = await buffer.client.gql<{ assets: { edges: { node: { id: string; status: string } }[] } }>("query($input: AssetsInput!) { assets(input: $input) { edges { node { id status } } } }", { input: { organizationId, ids: open } });
    for (const e of r.assets.edges) status.set(e.node.id, e.node.status);
  }
}

export async function uploadMedia(buffer: ReelBuffer, organizationId: string, media: Media, prefix: string, sleep: ChannelDeps["sleep"]): Promise<string[]> {
  const files = media.kind === "video" ? [{ bytes: media.bytes, name: media.name }] : media.jpgs.map((bytes, i) => ({ bytes, name: `${prefix}-${String(i + 1).padStart(2, "0")}.jpg` }));
  const assets: Asset[] = [];
  for (const f of files) {
    for (let attempt = 0; ; attempt++) {
      try {
        assets.push(await buffer.upload(organizationId, f.bytes, f.name));
        break;
      } catch (e) {
        // 30 uploads a minute, and Instagram's slides were just uploaded.
        if (!(e instanceof BufferError && e.status === 429) || attempt >= 2) throw e;
        await sleep(61_000);
      }
    }
  }
  await waitAll(buffer, organizationId, assets, sleep);
  return assets.map((a) => a.id);
}

/** Problems with the content itself, before anything is uploaded. */
export function contentProblem(channel: ChannelName, c: Content): string | null {
  if (c.media.kind === "photos") return channel === "youtube" ? "YouTube only takes videos" : c.media.jpgs.length < 1 || c.media.jpgs.length > 35 ? `${c.media.jpgs.length} images (TikTok takes 1-35)` : null;
  if (channel === "youtube" && c.media.durationSec !== null && c.media.durationSec > SHORT_MAX_SEC) return `the video is ${Math.round(c.media.durationSec)} s (a Short is at most ${SHORT_MAX_SEC} s)`;
  return null;
}

// ---------------------------------------------------------------------------
// One post on one channel
// ---------------------------------------------------------------------------

export interface SendResult {
  status: ExtrasStatus | "not live" | "too late" | "claimed elsewhere";
  ok: boolean;
}

const GOOD: readonly ExtrasStatus[] = ["PREPARING", "IN_FLIGHT", "SCHEDULED", "PUBLISHED", "SKIPPED"];

/** Whether this channel still has something to do for this post (used to avoid needless work). */
export async function wantsPost(d: ChannelDeps, postId: string, channel: ChannelName): Promise<boolean> {
  if (d.cfg[channel].mode !== "live") return false;
  const row = await channelRow(d.db, postId, channel);
  return !row || reclaimable(row, d.now());
}

export async function sendToChannel(d: ChannelDeps, post: ChannelPost): Promise<SendResult> {
  const { channel } = post;
  if (d.cfg[channel].mode !== "live") return { status: "not live", ok: true };
  const label = `\`${post.postId}\` ${channel}`;
  const key = { id: rowId(post.postId, channel), mode: "live" as const };
  const ahead = () => post.slotAt.getTime() - d.now().getTime();
  const done = (status: ExtrasStatus, note: string | null, ok: boolean): SendResult => {
    d.report(`- ${label}: **${status}**${note ? `: ${note}` : ""}`);
    return { status, ok };
  };

  const old = await channelRow(d.db, post.postId, channel);
  if (old && !reclaimable(old, d.now())) return done(old.status, old.note, GOOD.includes(old.status));
  if (ahead() < post.minAheadMs) {
    d.report(`- ${label}: too close to its slot, not posted${old?.note ? ` (last try: ${old.note})` : ""}`);
    return { status: "too late", ok: !old };
  }
  const claimed = await claimExtra(d.db, TABLE, { ...key, post_id: post.postId, channel, kind: post.kind, date_uk: ukDay(post.slotAt), slot_at: post.slotAt.toISOString(), buffer_post_id: null }, d.now());
  if (!claimed) return { status: "claimed elsewhere", ok: true };

  const finish = async (status: ExtrasStatus, note: string | null, id: string | null = null): Promise<SendResult> => {
    const n = note ? redact(note) : null;
    await updateExtra(d.db, TABLE, key, { status, note: n, buffer_post_id: id }, d.now());
    return done(status, n, status === "SCHEDULED");
  };

  let input: Record<string, unknown>;
  let check: PostCheck;
  try {
    if (!d.buffer) throw new Error("BUFFER_API_KEY is not set");
    const ch = await d.find(channel);
    const c = await post.build();
    const problem = channelProblem(ch) ?? contentProblem(channel, c);
    if (problem) throw new Error(problem);
    const limit = await limitProblem(d.buffer, ch, channel, post.slotAt, d.cfg, { ignore: d.notShort, report: d.report });
    if (limit) {
      await updateExtra(d.db, TABLE, key, { status: "SKIPPED", note: limit }, d.now());
      return done("SKIPPED", limit, false);
    }
    const assetIds = await uploadMedia(d.buffer, ch.organizationId, c.media, post.postId, d.sleep);
    if (ahead() < MIN_AFTER_UPLOAD_MS) throw new Error("the media was ready too close to the slot");
    await updateExtra(d.db, TABLE, key, { title: c.title, caption: c.text, media: assetIds.length }, d.now());
    input = channelInput(ch, channel, { text: c.text, title: c.title, kind: c.media.kind, assetIds }, post.slotAt, d.cfg);
    check = channelCheck(d.buffer, channel, { dueAt: post.slotAt, media: assetIds.length, title: c.title });
  } catch (e) {
    // Nothing was created: retried by the next run while there is time.
    return finish("FAILED", msg(e));
  }
  const r = await createOnce(d.buffer!, input, check, () => updateExtra(d.db, TABLE, key, { status: "IN_FLIGHT" }, d.now()));
  // Buffer's own posting limit: not posted on purpose, and not retried.
  if (channel === "youtube" && r.status === "FAILED" && isLimitRefusal(r.note)) {
    await updateExtra(d.db, TABLE, key, { status: "SKIPPED", note: r.note ? redact(r.note) : null }, d.now());
    return done("SKIPPED", r.note, false);
  }
  return finish(r.status, r.note, r.id);
}

// ---------------------------------------------------------------------------
// Follow-up and removal
// ---------------------------------------------------------------------------

/** Reads open posts of these kinds back from Buffer. Returns the number of problems. */
export async function settleChannels(d: ChannelDeps, kinds: readonly ChannelKind[]): Promise<number> {
  let bad = 0;
  const open = (await openExtras<ChannelRow>(d.db, TABLE, d.now())).filter((r) => kinds.includes(r.kind));
  for (const row of open) {
    const label = `\`${row.post_id}\` ${row.channel}`;
    try {
      if (!d.buffer) throw new Error("BUFFER_API_KEY is not set");
      const want = { media: row.media, text: row.caption ?? "", check: channelCheck(d.buffer, row.channel, { dueAt: new Date(row.slot_at), media: row.media, title: row.title }) };
      const s = await settleRow(d.buffer, () => d.find(row.channel), row, want, d.now());
      const note = s ? (s.note ? redact(s.note) : null) : row.note;
      if (s) await updateExtra(d.db, TABLE, row, { status: s.status, buffer_post_id: s.id, note, ...(s.link !== undefined ? { link: s.link } : {}) }, d.now());
      const status = s?.status ?? row.status;
      if (["ERROR", "NEEDS_REVIEW", "CHECK"].includes(status)) bad++;
      d.report(`- ${label}: ${status}${s?.link ? ` ${s.link}` : ""}${note ? `: ${note}` : ""}`);
    } catch (e) {
      bad++;
      d.report(`- ${label}: could not be read from Buffer: ${msg(e)}`);
    }
  }
  return bad;
}

/**
 * Takes a post back from every channel before its slot (skip-post, or a repo that is now hidden) and
 * marks it SKIPPED, so it isn't sent again. Posts that are already out stay. Returns what was done;
 * throws, after trying every channel, if one could not be removed.
 */
export async function removeFromChannels(db: Db, client: { deletePost(id: string): Promise<void> } | null, postId: string, reason: string, now: Date): Promise<string[]> {
  const rows = await db.all<ChannelRow>(`SELECT * FROM ${TABLE} WHERE post_id = ? AND mode = 'live' AND slot_at > ? AND status IN ('PREPARING', 'IN_FLIGHT', 'CHECK', 'SCHEDULED', 'FAILED')`, [postId, now.toISOString()]);
  const out: string[] = [];
  const failed: string[] = [];
  for (const r of rows) {
    try {
      if (r.buffer_post_id) {
        if (!client) throw new Error("BUFFER_API_KEY is not set");
        await client.deletePost(r.buffer_post_id);
      } else if (r.status === "IN_FLIGHT" || r.status === "CHECK") throw new Error("it is unclear if Buffer has it; look for it in Buffer and delete it by hand");
      await updateExtra(db, TABLE, r, { status: "SKIPPED", note: `removed: ${reason}` }, now);
      out.push(`${r.channel}: ${r.buffer_post_id ? "removed from Buffer" : "marked skipped"}`);
    } catch (e) {
      failed.push(`${r.channel}: ${msg(e)}`);
    }
  }
  if (failed.length) throw new Error(`${postId} could not be removed from ${failed.join("; ")}${out.length ? ` (done: ${out.join("; ")})` : ""}`);
  return out;
}

export const liveChannels = (cfg: ChannelsConfig) => CHANNEL_NAMES.filter((n) => cfg[n].mode === "live");
