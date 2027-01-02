/**
 * The teaser on Instagram and TikTok. Its clip goes into Buffer's media store with the upload; the
 * post itself is only created once the video is confirmed public, at most once per channel, at the
 * teaser time or a little later when another post is close. Other posts are only read.
 */
import { channelCheck, channelInput, limitProblem, uploadMedia } from "@/lib/channels/push";
import type { ChannelsConfig } from "@/lib/channels/config";
import { channelProblem, organisationChannels, pickChannel, type FoundChannel } from "@/lib/channels/resolve";
import type { Db } from "@/lib/db/types";
import { createOnce, settleRow, type PostCheck } from "@/lib/extras/push";
import type { ExtrasStatus } from "@/lib/extras/store";
import { reelPostInput, type ReelBuffer } from "@/lib/reels/buffer-video";
import { redact } from "@/lib/reels/redact";
import { verifyPost } from "@/lib/social/buffer";
import type { LongformConfig } from "./config";
import type { Script } from "./script";
import { addTeaser, teasersOf, updateTeaser, type TeaserChannel, type TeaserRow, type VideoRow } from "./store";
import { teaserCaption } from "./text";
import { teaserSlot, ukAt } from "./time";

/** Buffer's free plan. */
export const QUEUE_MAX = 10;

export interface TeaserDeps {
  db: Db;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  buffer: ReelBuffer | null;
  cfg: LongformConfig;
  channels: ChannelsConfig;
  instagramId: string;
  report: (line: string) => void;
}

const msg = (e: unknown) => redact((e as Error)?.message ?? e).slice(0, 300);

export const teaserChannels = (c: ChannelsConfig): TeaserChannel[] => ["instagram", ...(c.tiktok.mode === "live" ? (["tiktok"] as const) : [])];

async function find(d: TeaserDeps, channel: TeaserChannel): Promise<FoundChannel> {
  if (!d.buffer) throw new Error("BUFFER_API_KEY is not set");
  const all = await organisationChannels(d.buffer.client, d.instagramId);
  const ch = channel === "tiktok" ? pickChannel(all, "tiktok", d.channels.tiktok) : all.find((c) => c.id === d.instagramId)!;
  if (channel === "instagram" && ch.service !== "instagram") throw new Error(`Buffer channel ${ch.id} is ${ch.service}, not instagram`);
  const problem = channelProblem(ch);
  if (problem) throw new Error(problem);
  return ch;
}

/** Puts the clip into Buffer for every channel that doesn't have it yet. Creates no post. */
export async function prepareTeasers(d: TeaserDeps, row: Pick<VideoRow, "id" | "week" | "mode">, script: Script, clip: Buffer, handle: string): Promise<void> {
  if (row.mode !== "live") return;
  const have = new Set((await teasersOf(d.db, row.id)).map((t) => t.channel));
  for (const channel of teaserChannels(d.channels)) {
    if (have.has(channel)) continue;
    const base = { video_id: row.id, channel, slot_at: ukAt(row.week, d.cfg.teaser.time).toISOString(), caption: teaserCaption(script, channel, handle) };
    try {
      const ch = await find(d, channel);
      const [assetId] = await uploadMedia(d.buffer!, ch.organizationId, { kind: "video", bytes: clip, name: `${row.id}-${channel}.mp4`, durationSec: null }, row.id, d.sleep);
      await addTeaser(d.db, { ...base, status: "READY", asset_id: assetId, note: null }, d.now());
      d.report(`- Teaser for ${channel}: clip is ready in Buffer, the post is created after the video is public`);
    } catch (e) {
      await addTeaser(d.db, { ...base, status: "ERROR", asset_id: null, note: `the clip could not be put into Buffer: ${msg(e)}` }, d.now());
      d.report(`- Teaser for ${channel}: **ERROR** ${msg(e)}`);
    }
  }
}

/** The teaser couldn't be made: one SKIPPED row per channel says why, on /health and in the alerts. Sends nothing. */
export async function skipTeasers(d: Pick<TeaserDeps, "db" | "now" | "cfg" | "channels" | "report">, row: Pick<VideoRow, "id" | "week" | "mode">, script: Script, reason: string, handle: string): Promise<void> {
  if (row.mode !== "live") return;
  for (const channel of teaserChannels(d.channels)) {
    const base = { video_id: row.id, channel, slot_at: ukAt(row.week, d.cfg.teaser.time).toISOString(), caption: teaserCaption(script, channel, handle) };
    if (await addTeaser(d.db, { ...base, status: "SKIPPED", asset_id: null, note: `no teaser this week, the video went out without it: ${reason}` }, d.now())) d.report(`- Teaser for ${channel}: **SKIPPED** ${reason}`);
  }
}

const check = (d: TeaserDeps, channel: TeaserChannel, dueAt: Date): PostCheck =>
  channel === "tiktok"
    ? channelCheck({ dueAt, media: 1 })
    : async (p) => {
        const basic = verifyPost(p, { dueAt, assets: 1 });
        if (basic) return basic;
        const type = await d.buffer!.client.getPostType(p.id);
        return type === "reel" ? null : `Buffer post ${p.id} is a ${type ?? "post of unknown type"}, not a reel`;
      };

async function send(d: TeaserDeps, t: TeaserRow, week: string): Promise<string> {
  const buffer = d.buffer!;
  const ch = await find(d, t.channel);
  const day = ukAt(week, "12:00").getTime();
  const others = await buffer.listPosts(ch.organizationId, ch.id, {
    status: ["scheduled", "sending", "sent"],
    dueAt: { start: new Date(day - 12 * 3_600_000).toISOString(), end: new Date(day + 12 * 3_600_000).toISOString() },
  });
  const slot = teaserSlot(d.now(), week, d.cfg, others.map((p) => Date.parse(p.dueAt ?? "")).filter(Number.isFinite));
  if (!slot) {
    await updateTeaser(d.db, t.id, { status: "SKIPPED", note: t.note ?? `no free time before ${d.cfg.teaser.latest}` }, d.now(), t.status);
    return "SKIPPED: no free time left today";
  }
  const queued = await buffer.listPosts(ch.organizationId, ch.id, { status: ["scheduled"] });
  const limit = queued.length >= QUEUE_MAX ? `Buffer's queue is full (${queued.length} posts)` : await limitProblem(buffer, ch, "tiktok", slot);
  if (limit) {
    await updateTeaser(d.db, t.id, { note: limit }, d.now(), t.status);
    return `waiting: ${limit}`;
  }
  const input =
    t.channel === "instagram"
      ? reelPostInput({ channelId: ch.id, text: t.caption, assetId: t.asset_id!, dueAt: slot })
      : channelInput(ch, "tiktok", { text: t.caption, title: "", kind: "video", assetIds: [t.asset_id!] }, slot);
  // Only the run that moves the row on may create the post.
  let mine = false;
  const r = await createOnce(buffer, input, check(d, t.channel, slot), async () => {
    mine = await updateTeaser(d.db, t.id, { status: "IN_FLIGHT", slot_at: slot.toISOString(), note: null }, d.now(), t.status);
    if (!mine) throw new Error("another run is sending this teaser");
  });
  await updateTeaser(d.db, t.id, { status: r.status, buffer_post_id: r.id, note: r.note ? redact(r.note) : null }, d.now());
  return `${r.status} for ${slot.toISOString()}${r.note ? `: ${redact(r.note)}` : ""}`;
}

/** Sends or follows up the teasers of a video that is public. Returns how many need a person. */
export async function followTeasers(d: TeaserDeps, row: Pick<VideoRow, "id" | "week" | "status" | "mode">): Promise<number> {
  if (row.mode !== "live" || row.status !== "PUBLIC") return 0;
  let bad = 0;
  for (const t of await teasersOf(d.db, row.id)) {
    let line: string;
    try {
      if (["PUBLISHED", "SKIPPED", "ERROR", "NEEDS_REVIEW"].includes(t.status)) continue;
      if (!d.buffer) throw new Error("BUFFER_API_KEY is not set");
      if (t.status === "READY" || t.status === "FAILED") line = await send(d, t, row.week);
      else {
        const s = await settleRow(d.buffer, () => find(d, t.channel), { ...t, status: t.status as ExtrasStatus }, { media: 1, text: t.caption, check: check(d, t.channel, new Date(t.slot_at)) }, d.now());
        if (s) await updateTeaser(d.db, t.id, { status: s.status as TeaserRow["status"], buffer_post_id: s.id, note: s.note ? redact(s.note) : null, ...(s.link !== undefined ? { link: s.link } : {}) }, d.now());
        line = `${s?.status ?? t.status}${s?.link ? ` ${s.link}` : ""}${s?.note ? `: ${redact(s.note)}` : ""}`;
      }
    } catch (e) {
      line = `could not be handled: ${msg(e)}`;
      bad++;
    }
    d.report(`- Teaser on ${t.channel}: ${line}`);
  }
  return bad + (await teasersOf(d.db, row.id)).filter((t) => ["ERROR", "NEEDS_REVIEW", "CHECK", "SKIPPED"].includes(t.status)).length;
}
