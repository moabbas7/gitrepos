/**
 * Uploads the video, at most once per row, and follows it up. The row goes to IN_FLIGHT before the
 * first byte; an upload whose answer was lost becomes CHECK and is only ever looked up by its tag.
 * Our YouTube scopes can't edit or delete a video, so anything wrong afterwards is reported.
 */
import type { Db } from "@/lib/db/types";
import { redact } from "@/lib/reels/redact";
import { modeGate, type LongformConfig } from "./config";
import { insertBody, uploadTag } from "./meta";
import type { Script } from "./script";
import { STALE_MS, updateVideo, type VideoRow } from "./store";
import type { Timings } from "./timeline";
import type { ReadRange, VideoState, Youtube } from "./youtube";

/** Closer to its publish time than this, a live video isn't uploaded any more: it would go public half processed. */
export const MIN_LEAD_MS = 15 * 60_000;
/** Not public this long after its time: a problem. */
export const PUBLIC_GRACE_MS = 10 * 60_000;
const GIVE_UP_MS = 2 * 3_600_000;

export interface PublishDeps {
  db: Db;
  now: () => Date;
  youtube: Pick<Youtube, "checkChannel" | "findByTag" | "upload" | "videos" | "setThumbnail"> | null;
  cfg: LongformConfig;
  handle: string;
  report: (line: string) => void;
}

export interface Files {
  size: number;
  read: ReadRange;
  thumb: Buffer;
  seconds: number;
}

const msg = (e: unknown) => redact((e as Error)?.message ?? e).slice(0, 400);

/** What is not as asked with an uploaded video, or null. */
export function stateProblem(v: VideoState, row: Pick<VideoRow, "mode" | "publish_at">, now: Date): string | null {
  if (["failed", "rejected", "deleted"].includes(v.uploadStatus)) return `YouTube ${v.uploadStatus} the video${v.reason ? ` (${v.reason})` : ""}`;
  if (v.processing === "failed" || v.processing === "terminated") return `YouTube could not process the video${v.reason ? ` (${v.reason})` : ""}`;
  if (row.mode !== "live") return v.privacy === "private" ? null : `the test video is ${v.privacy}, not private: change it in YouTube Studio`;
  if (v.privacy === "public") return null;
  const late = now.getTime() - Date.parse(row.publish_at);
  if (late > PUBLIC_GRACE_MS) return `YouTube still has the video as ${v.privacy} ${Math.round(late / 60_000)} min after its publish time: publish it by hand in YouTube Studio`;
  if (late < 0 && !v.publishAt) return `YouTube forced the video to ${v.privacy} and dropped its publish time: check the channel's upload settings in YouTube Studio`;
  if (late < 0 && Date.parse(v.publishAt!) !== Date.parse(row.publish_at)) return `YouTube has publish time ${v.publishAt}, not ${row.publish_at}`;
  return null;
}

/** The row's new values for a video as YouTube has it now. */
export function readBack(v: VideoState, row: Pick<VideoRow, "mode" | "publish_at">, now: Date) {
  const problem = stateProblem(v, row, now);
  const gone = ["failed", "rejected", "deleted"].includes(v.uploadStatus) || v.processing === "failed";
  const late = now.getTime() - Date.parse(row.publish_at);
  const status = gone ? "ERROR" : row.mode === "live" && v.privacy === "public" && late >= -60_000 ? "PUBLIC" : row.mode === "live" && late > GIVE_UP_MS ? "ERROR" : "UPLOADED";
  return { status, youtube_id: v.id, privacy: v.privacy, processing: v.processing ?? v.uploadStatus, duration_sec: v.seconds, problem } as const;
}

/**
 * Sends one rendered video. `recheck` looks at the repos again (hidden, spam, content filter).
 * Returns the row's new status; everything is stored and reported.
 */
export async function publishVideo(d: PublishDeps, row: VideoRow, script: Script, timings: Timings, files: Files, recheck: () => Promise<string | null>): Promise<VideoRow["status"]> {
  const gate = modeGate(row.mode, undefined);
  const say = (status: VideoRow["status"], note: string | null) => {
    d.report(`- Video \`${row.id}\` (${row.mode}): **${status}**${note ? `: ${note}` : ""}`);
    return status;
  };
  const fail = async (note: string, extra: Partial<VideoRow> = {}) => {
    await updateVideo(d.db, row, { status: "FAILED", note, ...extra }, d.now());
    return say("FAILED", note);
  };
  if (!gate.uploads) {
    await updateVideo(d.db, row, { status: "RENDERED", duration_sec: Math.round(files.seconds), note: null }, d.now(), "WORKING");
    return say("RENDERED", "dry run, nothing was uploaded");
  }

  const publishAt = new Date(row.publish_at);
  const tag = uploadTag(row.id, row.mode);
  let body;
  try {
    const bad = await recheck();
    // The stored script is about a repo we no longer show: the next try starts from the topic.
    if (bad) return await fail(`a repo can't be used any more: ${bad}`, { script: null, repos: "[]", family: null, variant: null, title: null });
    if (gate.publishes && publishAt.getTime() - d.now().getTime() < MIN_LEAD_MS) return await fail("ready too late for this week's publish time, not uploaded");
    body = insertBody(script, timings, { gate, publishAt, tag, categoryId: d.cfg.categoryId });
    if (!d.youtube) throw new Error("the YouTube keys are not set (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN)");
    await d.youtube.checkChannel(d.handle);
    const there = await d.youtube.findByTag(tag);
    if (there) {
      const set = readBack(there, row, d.now());
      await updateVideo(d.db, row, { ...set, note: "it was already on YouTube" }, d.now());
      return say(set.status, `already on YouTube, not uploaded again${set.problem ? `. ${set.problem}` : ""}`);
    }
  } catch (e) {
    return fail(msg(e));
  }

  if (!(await updateVideo(d.db, row, { status: "IN_FLIGHT", note: null }, d.now(), "WORKING"))) return say(row.status, "another run has this video, not uploaded");
  const r = await d.youtube.upload(body, files.size, files.read, { notify: gate.publishes });
  if (r.kind === "failed") return fail(msg(r.message));
  if (r.kind === "unclear") {
    await updateVideo(d.db, row, { status: "CHECK", note: msg(r.message) }, d.now());
    return say("CHECK", `${msg(r.message)}; it will be looked for on the channel, never uploaded again`);
  }
  await updateVideo(d.db, row, { status: "UPLOADED", youtube_id: r.id, note: null }, d.now());
  const thumb = await d.youtube.setThumbnail(r.id, files.thumb);
  await updateVideo(d.db, row, { thumbnail: thumb ? "failed" : "set", note: thumb ? msg(`thumbnail: ${thumb}`) : null }, d.now());
  if (thumb) d.report(`- Thumbnail refused: ${msg(thumb)}`);
  try {
    const [v] = await d.youtube.videos([r.id]);
    if (!v) throw new Error("YouTube doesn't list the video yet");
    const set = readBack(v, row, d.now());
    await updateVideo(d.db, row, set, d.now());
    d.report(`- Read back: ${v.privacy}, publish time ${v.publishAt ?? "none"}, ${v.processing ?? v.uploadStatus}, ${v.seconds ?? "?"} s`);
    return say(set.status, `https://youtu.be/${r.id}${set.problem ? `. ${set.problem}` : ""}`);
  } catch (e) {
    d.report(`- Could not be read back yet: ${msg(e)}`);
    return say("UPLOADED", `https://youtu.be/${r.id}`);
  }
}

/** Uploaded or unclear videos that still need looking at. */
export const openVideos = (db: Db, now: Date) =>
  db.all<VideoRow>("SELECT * FROM longform_videos WHERE mode <> 'dry-run' AND status IN ('IN_FLIGHT', 'CHECK', 'UPLOADED') AND publish_at > ? ORDER BY publish_at", [new Date(now.getTime() - 3 * 86_400_000).toISOString()]);

/**
 * One look at an open video. `thumb` draws the thumbnail again when YouTube refused it before;
 * `recheck` (before a live video's time) looks at its repos. Returns the row as it is afterwards.
 */
export async function followVideo(d: PublishDeps, row: VideoRow, o: { thumb: (row: VideoRow) => Promise<Buffer>; recheck: (row: VideoRow) => Promise<string | null> }): Promise<VideoRow> {
  const now = d.now();
  if (row.status === "IN_FLIGHT" && now.getTime() - Date.parse(row.updated_at) < STALE_MS) return row;
  if (!d.youtube) throw new Error("the YouTube keys are not set");
  const v = row.youtube_id ? ((await d.youtube.videos([row.youtube_id]))[0] ?? null) : await d.youtube.findByTag(uploadTag(row.id, row.mode));
  let set: Partial<VideoRow>;
  if (v) set = { ...readBack(v, row, now), ...(row.youtube_id ? {} : { note: null }) };
  else if (row.youtube_id) set = { status: "ERROR", problem: "the video is no longer on YouTube" };
  else set = { status: "CHECK", problem: "it is unclear if the upload arrived, and no such video is on the channel: look in YouTube Studio" };
  if (v && set.status === "UPLOADED" && !set.problem && row.mode === "live" && Date.parse(row.publish_at) > now.getTime()) {
    const bad = await o.recheck(row);
    if (bad) set.problem = `a repo in it can't be shown any more (${bad}): cancel or edit the video in YouTube Studio`;
  }
  if (v && set.status !== "ERROR" && row.thumbnail !== "set") {
    const why = await d.youtube.setThumbnail(v.id, await o.thumb(row));
    set.thumbnail = why ? "failed" : "set";
    set.note = why ? msg(`thumbnail: ${why}`) : null;
  }
  await updateVideo(d.db, row, set, now);
  const after = { ...row, ...set };
  d.report(`- Video \`${row.id}\` (${row.mode}): **${after.status}**, ${after.privacy ?? "?"}, ${after.processing ?? "?"}${after.youtube_id ? ` https://youtu.be/${after.youtube_id}` : ""}${after.problem ? `: ${after.problem}` : ""}${after.thumbnail === "failed" ? `. ${after.note}` : ""}`);
  return after;
}
