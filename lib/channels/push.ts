/**
 * Sends one post to TikTok through Buffer, at most once per (post, channel), and follows it up.
 * YouTube Shorts are uploaded with the YouTube API instead (./shorts.ts); this file only reads back
 * the YouTube posts Buffer still has from before. Never touches an Instagram post or its rows, and
 * never throws for a problem with one channel: the row and the report say what happened.
 *
 * Same life cycle as launch posts (lib/extras/push.ts): row claimed -> media uploaded -> IN_FLIGHT ->
 * one create call -> read back -> SCHEDULED, or deleted and NEEDS_REVIEW if Buffer wouldn't publish
 * it automatically, on time and as asked. Buffer refusing the create call (other than an unexpected
 * error) won't change on retry: ERROR, recorded once and not retried.
 */
import type { Db } from "@/lib/db/types";
import { createOnce, settleRow, type PostCheck } from "@/lib/extras/push";
import { claimExtra, getExtra, openExtras, reclaimable, updateExtra, type ChannelRow, type ExtrasStatus } from "@/lib/extras/store";
import type { ReelBuffer } from "@/lib/reels/buffer-video";
import { redact } from "@/lib/reels/redact";
import { BufferError, verifyPost, type Asset } from "@/lib/social/buffer";
import { ukDay } from "@/lib/social/schedule";
import { CHANNEL_NAMES, type ChannelName, type ChannelsConfig } from "./config";
import { channelProblem, organisationChannels, pickChannel, type FoundChannel } from "./resolve";
import { followShort, Refusal, SHORT_MAX_SEC, type ShortsYoutube } from "./shorts";

export type ChannelKind = ChannelRow["kind"];
const TABLE = "channel_posts";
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
  /** YouTube Data API client for Shorts (./shorts.ts); null/absent when the keys are not set. */
  youtube?: ShortsYoutube | null;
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

/** The createPost input (TikTok only: YouTube Shorts don't go through Buffer). dueAt null = draft. */
export function channelInput(ch: Pick<FoundChannel, "id">, channel: ChannelName, c: { text: string; title: string; kind: Media["kind"]; assetIds: string[] }, dueAt: Date | null): Record<string, unknown> {
  if (channel !== "tiktok") throw new Error("YouTube Shorts are uploaded with the YouTube API, not through Buffer");
  const metadata = c.kind === "photos" && c.title ? { tiktok: { title: c.title } } : null;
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

/** Read-back: state, automatic publishing, time and media. */
export function channelCheck(want: { dueAt: Date | null; media: number }): PostCheck {
  return async (p) => verifyPost(p, { dueAt: want.dueAt, assets: want.media });
}

export interface LimitOptions {
  /** Notes for the run log (e.g. a limit reading from Buffer that was not usable). */
  report?: (line: string) => void;
}

/** Why a post at `dueAt` would break the channel's daily limit in Buffer, or null. Throws if Buffer can't be asked. */
export async function limitProblem(buffer: ReelBuffer, ch: FoundChannel, channel: ChannelName, dueAt: Date, o: LimitOptions = {}): Promise<string | null> {
  const r = await buffer.client.gql<{ dailyPostingLimits: { channelId: string; isAtLimit: boolean; limit: number | null; scheduled: number; sent: number }[] }>(
    "query($input: DailyPostingLimitsInput!) { dailyPostingLimits(input: $input) { channelId isAtLimit limit scheduled sent } }",
    { input: { channelIds: [ch.id], date: dueAt.toISOString() } },
  );
  const l = r.dailyPostingLimits.find((x) => x.channelId === ch.id);
  if (!l) throw new Error(`Buffer gave no posting limit for the ${channel} channel`);
  // Only a real number counts: Buffer has answered "at limit" with limit 0 and nothing used (Dec 2026).
  if (!l.isAtLimit) return null;
  if (!l.limit || l.limit <= 0 || l.sent + l.scheduled < l.limit) {
    o.report?.(`- ${channel}: Buffer gave no usable daily limit (isAtLimit with ${l.sent} sent + ${l.scheduled} scheduled, limit ${l.limit}); ignored`);
    return null;
  }
  return `Buffer's daily limit is reached (${l.sent} sent + ${l.scheduled} scheduled, limit ${l.limit})`;
}

/**
 * Buffer refused the create call for a reason that won't change by trying again (its plan, an
 * invalid input, a posting limit), not an unexpected error on its side.
 */
export const isDeterministicRefusal = (note: string | null) => /^Buffer refused it: /.test(note ?? "") && !/^Buffer refused it: (UnexpectedError|HTTP 5)/i.test(note ?? "");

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

/** Problems with the content itself, before anything is uploaded (these won't change on retry). */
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
  if (channel !== "tiktok") throw new Error("YouTube Shorts are uploaded with sendShort (lib/channels/shorts.ts), not through Buffer");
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
    const problem = channelProblem(ch);
    if (problem) throw new Error(problem);
    const bad = contentProblem(channel, c);
    if (bad) throw new Refusal(bad);
    const limit = await limitProblem(d.buffer, ch, channel, post.slotAt, { report: d.report });
    if (limit) {
      await updateExtra(d.db, TABLE, key, { status: "SKIPPED", note: limit }, d.now());
      return done("SKIPPED", limit, false);
    }
    const assetIds = await uploadMedia(d.buffer, ch.organizationId, c.media, post.postId, d.sleep);
    if (ahead() < MIN_AFTER_UPLOAD_MS) throw new Error("the media was ready too close to the slot");
    await updateExtra(d.db, TABLE, key, { title: c.title, caption: c.text, media: assetIds.length }, d.now());
    input = channelInput(ch, channel, { text: c.text, title: c.title, kind: c.media.kind, assetIds }, post.slotAt);
    check = channelCheck({ dueAt: post.slotAt, media: assetIds.length });
  } catch (e) {
    // Nothing was created: retried by the next run while there is time, unless it won't change.
    return e instanceof Refusal ? finish("ERROR", `refused, not retried: ${msg(e)}`) : finish("FAILED", msg(e));
  }
  const r = await createOnce(d.buffer!, input, check, () => updateExtra(d.db, TABLE, key, { status: "IN_FLIGHT" }, d.now()));
  // Recorded once (the Worker alerts once), not retried every 10 minutes.
  if (r.status === "FAILED" && isDeterministicRefusal(r.note)) return finish("ERROR", `refused, not retried: ${r.note}`);
  return finish(r.status, r.note, r.id);
}

// ---------------------------------------------------------------------------
// Follow-up and removal
// ---------------------------------------------------------------------------

/**
 * Reads open posts of these kinds back: from Buffer, or from YouTube for Shorts uploaded there.
 * Returns the number of problems (a Short only counts in the run that finds it, not in every run).
 */
export async function settleChannels(d: ChannelDeps, kinds: readonly ChannelKind[]): Promise<number> {
  let bad = 0;
  const open = (await openExtras<ChannelRow>(d.db, TABLE, d.now())).filter((r) => kinds.includes(r.kind));
  for (const row of open) {
    const label = `\`${row.post_id}\` ${row.channel}`;
    if (row.via === "youtube") {
      try {
        const s = await followShort(d, row);
        if (s) await updateExtra(d.db, TABLE, row, s, d.now());
        const status = s?.status ?? row.status;
        if (s && s.status !== row.status && ["ERROR", "NEEDS_REVIEW", "CHECK"].includes(s.status)) bad++;
        const note = s ? s.note : row.note;
        d.report(`- ${label}: ${status}${s?.link ? ` ${s.link}` : ""}${note ? `: ${note}` : ""}`);
      } catch (e) {
        bad++;
        d.report(`- ${label}: could not be read from YouTube: ${msg(e)}`);
      }
      continue;
    }
    try {
      if (!d.buffer) throw new Error("BUFFER_API_KEY is not set");
      const want = { media: row.media, text: row.caption ?? "", check: channelCheck({ dueAt: new Date(row.slot_at), media: row.media }) };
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
      // Our YouTube scopes can't delete a video.
      if (r.via === "youtube" && (r.youtube_id || r.status === "IN_FLIGHT" || r.status === "CHECK")) throw new Error("the Short is (or may be) on YouTube: delete it in YouTube Studio");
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
