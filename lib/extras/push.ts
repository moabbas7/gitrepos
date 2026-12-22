/**
 * Sends one launch carousel or Story to Buffer and follows it up (createOnce and settleRow also serve
 * TikTok and YouTube, lib/channels/push.ts). The create call is made at most
 * once per row: if its result is unclear the row becomes CHECK and is only ever looked up in
 * Buffer, never sent again. Every created post is read back, and one that Buffer wouldn't publish
 * automatically, on time, with every image and the right type, is deleted.
 */
import { postOutcome, verifyPost, type BufferPost } from "@/lib/social/buffer";
import type { ReelBuffer } from "@/lib/reels/buffer-video";
import type { BaseRow, ExtrasRow, ExtrasStatus } from "./store";
import { STALE_MS } from "./store";

export interface ExtraPost {
  type: "post" | "story";
  /** Ignored for a Story. */
  text: string;
  dueAt: Date;
  images: Buffer[];
  altTexts: string[];
  title: string;
  name: string;
}

export interface PushResult {
  status: Extract<ExtrasStatus, "SCHEDULED" | "FAILED" | "CHECK" | "NEEDS_REVIEW">;
  id: string | null;
  note: string | null;
}

const msg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);

/** Why a post in Buffer isn't the one we asked for, or null. */
async function problemWith(buffer: ReelBuffer, p: BufferPost, want: { dueAt: Date; images: number; type: "post" | "story" }): Promise<string | null> {
  const basic = verifyPost(p, { dueAt: want.dueAt, assets: want.images });
  if (basic) return basic;
  const type = await buffer.client.getPostType(p.id);
  if (type !== want.type) return `Buffer post ${p.id} is a ${type ?? "post of unknown type"}, not a ${want.type}`;
  if (want.type === "story" && p.text) return `Buffer post ${p.id} has text; a Story must be the image only`;
  return null;
}

async function removeBad(buffer: ReelBuffer, id: string, problem: string): Promise<PushResult> {
  try {
    await buffer.client.deletePost(id);
    return { status: "NEEDS_REVIEW", id, note: `${problem}. Deleted from Buffer, not retried` };
  } catch (e) {
    return { status: "CHECK", id, note: `${problem}. Deleting it failed (${msg(e)}): delete it in Buffer by hand` };
  }
}

/** `markInFlight` is called (and must be stored) right before the one create call. */
export async function pushOnce(buffer: ReelBuffer, channelId: string, post: ExtraPost, markInFlight: () => Promise<void>): Promise<PushResult> {
  let input: Record<string, unknown>;
  try {
    const ch = await buffer.findChannel(channelId);
    if (!ch) throw new Error(`Buffer channel ${channelId} was not found`);
    if (ch.service !== "instagram") throw new Error(`Buffer channel ${channelId} is ${ch.service}, not instagram`);
    if (ch.isDisconnected) throw new Error("the Instagram channel is disconnected in Buffer");
    if (ch.isQueuePaused) throw new Error("the Instagram channel is paused in Buffer");
    const assetIds = await buffer.client.uploadImages(ch.organizationId, post.images, post.name);
    input = await buffer.client.buildInput({ channel: ch, text: post.text, dueAt: post.dueAt, assetIds, title: post.title, altTexts: post.altTexts, type: post.type });
  } catch (e) {
    return { status: "FAILED", id: null, note: msg(e) };
  }
  return createOnce(buffer, input, (p) => problemWith(buffer, p, { dueAt: post.dueAt, images: post.images.length, type: post.type }), markInFlight);
}

/** Why a post as Buffer has it isn't the one we asked for, or null. */
export type PostCheck = (p: BufferPost) => Promise<string | null>;

/** The one create call, the read-back, and the deletion of a post that isn't as asked. */
export async function createOnce(buffer: ReelBuffer, input: Record<string, unknown>, check: PostCheck, markInFlight: () => Promise<void>): Promise<PushResult> {
  await markInFlight();
  const c = await buffer.createPost(input);
  if (c.kind === "rejected") return { status: "FAILED", id: null, note: `Buffer refused it: ${c.message}` };
  if (c.kind === "ambiguous") return { status: "CHECK", id: null, note: `unclear if Buffer created it (${c.message}); not sent again` };
  let problem: string | null;
  try {
    problem = await check(await buffer.getPost(c.id));
  } catch (e) {
    return { status: "CHECK", id: c.id, note: `created, but reading it back failed: ${msg(e)}` };
  }
  return problem ? removeBad(buffer, c.id, problem) : { status: "SCHEDULED", id: c.id, note: null };
}

export type Settled = { status: ExtrasStatus; id: string | null; note: string | null; link?: string | null };

/** Still not sent this long after its time: it didn't go out. */
const NOT_SENT_MS = 30 * 60_000;

/**
 * Looks an open row up in Buffer: before its time that it is still as asked, afterwards whether it
 * was sent. Null = nothing to change yet. Throws if Buffer can't be read.
 */
export async function settleExtra(buffer: ReelBuffer, channelId: string, row: ExtrasRow, want: { type: "post" | "story"; images: number; text: string }, now: Date): Promise<Settled | null> {
  return settleRow(
    buffer,
    async () => {
      const ch = await buffer.findChannel(channelId);
      if (!ch) throw new Error(`Buffer channel ${channelId} was not found`);
      return ch;
    },
    row,
    { media: want.images, text: want.type === "story" ? "" : want.text, check: (p) => problemWith(buffer, p, { dueAt: new Date(row.slot_at), images: want.images, type: want.type }) },
    now,
  );
}

/** settleExtra for any channel. `findChannel` is only called when the row has no Buffer post id. */
export async function settleRow(
  buffer: ReelBuffer,
  findChannel: () => Promise<{ id: string; organizationId: string }>,
  row: Pick<BaseRow, "status" | "updated_at" | "slot_at" | "buffer_post_id">,
  want: { media: number; text: string; check: PostCheck },
  now: Date,
): Promise<Settled | null> {
  if (row.status === "IN_FLIGHT" && now.getTime() - Date.parse(row.updated_at) < STALE_MS) return null;
  const dueAt = new Date(row.slot_at);
  let id = row.buffer_post_id;
  if (!id) {
    // The create call's result was lost: find the post by its exact time, text and image count.
    const ch = await findChannel();
    const near = await buffer.listPosts(ch.organizationId, ch.id, {
      status: ["scheduled", "sending", "sent", "error"],
      dueAt: { start: new Date(dueAt.getTime() - 60_000).toISOString(), end: new Date(dueAt.getTime() + 60_000).toISOString() },
    });
    const mine = near.filter((p) => p.dueAt && Date.parse(p.dueAt) === dueAt.getTime() && p.assetIds.length === want.media && (p.text ?? "") === want.text);
    if (mine.length !== 1) return row.status === "IN_FLIGHT" ? { status: "CHECK", id: null, note: "the run stopped during the create call and no matching post is in Buffer; check by hand" } : null;
    id = mine[0].id;
  }
  const p = await buffer.getPost(id);
  if (dueAt > now && p.status === "scheduled") {
    const problem = await want.check(p);
    if (problem) return removeBad(buffer, id, problem);
    return row.status === "SCHEDULED" ? null : { status: "SCHEDULED", id, note: null };
  }
  const o = postOutcome(p);
  if (o.kind === "sent") return { status: "PUBLISHED", id, note: null, link: o.link };
  if (o.kind === "error") return { status: "ERROR", id, note: `Buffer: ${o.message}` };
  const late = now.getTime() - dueAt.getTime();
  if (late > NOT_SENT_MS && o.status !== "sending") return { status: "ERROR", id, note: `not sent ${Math.round(late / 60_000)} min after its time (Buffer status ${o.status})` };
  return row.status === "SCHEDULED" ? null : { status: "SCHEDULED", id, note: null };
}
