/** longform_videos, longform_teasers and longform_prices (migrations/0010_longform.sql). */
import type { Db, SqlValue } from "@/lib/db/types";
import type { LongMode } from "./config";
import type { Price } from "./prices";

export type VideoStatus = "WORKING" | "FAILED" | "RENDERED" | "IN_FLIGHT" | "CHECK" | "UPLOADED" | "PUBLIC" | "ERROR";
export type TeaserStatus = "READY" | "IN_FLIGHT" | "CHECK" | "SCHEDULED" | "PUBLISHED" | "FAILED" | "NEEDS_REVIEW" | "ERROR" | "SKIPPED";
export type TeaserChannel = "instagram" | "tiktok";

/** Tries at rendering one week's video. */
export const MAX_ATTEMPTS = 5;
/** A WORKING row this old was left by a crashed run (longer than the workflow's time limit). */
export const STALE_MS = 190 * 60_000;

export interface VideoRow {
  id: string;
  mode: LongMode;
  week: string;
  publish_at: string;
  status: VideoStatus;
  family: string | null;
  variant: string | null;
  title: string | null;
  repos: string;
  script: string | null;
  youtube_id: string | null;
  privacy: string | null;
  processing: string | null;
  duration_sec: number | null;
  thumbnail: "set" | "failed" | null;
  problem: string | null;
  note: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

export interface TeaserRow {
  id: string;
  video_id: string;
  channel: TeaserChannel;
  slot_at: string;
  status: TeaserStatus;
  caption: string;
  asset_id: string | null;
  buffer_post_id: string | null;
  link: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export const getVideo = (db: Db, id: string, mode: LongMode) => db.first<VideoRow>("SELECT * FROM longform_videos WHERE id = ? AND mode = ?", [id, mode]);

export const reclaimable = (r: Pick<VideoRow, "status" | "attempts" | "updated_at">, now: Date) =>
  r.attempts < MAX_ATTEMPTS && (r.status === "FAILED" || (r.status === "WORKING" && now.getTime() - Date.parse(r.updated_at) > STALE_MS));

/**
 * Takes the week's row for this run: a new one, or one whose earlier try sent nothing. A finished dry
 * run may always be repeated. Null: another run has it, it is done, or it is out of tries.
 */
export async function claimVideo(db: Db, key: { id: string; mode: LongMode; week: string; publishAt: Date }, now: Date, byHand = false): Promise<VideoRow | null> {
  const iso = now.toISOString();
  const ins = await db.run("INSERT OR IGNORE INTO longform_videos (id, mode, week, publish_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'WORKING', ?, ?)", [key.id, key.mode, key.week, key.publishAt.toISOString(), iso, iso]);
  if (ins.changes > 0) return getVideo(db, key.id, key.mode);
  const old = await getVideo(db, key.id, key.mode);
  if (!old) return null;
  // By hand, a dry run starts over (new topic, new script), and a failed week gets fresh tries.
  const again = byHand && key.mode === "dry-run" && (old.status === "RENDERED" || old.status === "FAILED");
  const retry = reclaimable(old, now) || (byHand && old.status === "FAILED");
  if (!again && !retry) return null;
  const reset = again ? ", family = NULL, variant = NULL, title = NULL, repos = '[]', script = NULL" : "";
  const upd = await db.run(`UPDATE longform_videos SET status = 'WORKING', note = NULL, attempts = ?${reset}, updated_at = ? WHERE id = ? AND mode = ? AND status = ? AND updated_at = ?`, [
    byHand ? 1 : old.attempts + 1,
    iso,
    key.id,
    key.mode,
    old.status,
    old.updated_at,
  ]);
  return upd.changes > 0 ? getVideo(db, key.id, key.mode) : null;
}

type VideoPatch = Partial<Omit<VideoRow, "id" | "mode" | "week" | "publish_at" | "created_at" | "updated_at" | "attempts">>;

/** `from`: only when the row still has this status (false when it doesn't). */
export async function updateVideo(db: Db, key: { id: string; mode: LongMode }, set: VideoPatch, now: Date, from?: VideoStatus): Promise<boolean> {
  const names = Object.keys(set) as (keyof VideoPatch)[];
  const val = (k: keyof VideoPatch): SqlValue => (k === "note" || k === "problem" ? (set[k]?.slice(0, 500) ?? null) : (set[k] ?? null));
  const r = await db.run(`UPDATE longform_videos SET ${names.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND mode = ?${from ? " AND status = ?" : ""}`, [
    ...names.map(val),
    now.toISOString(),
    key.id,
    key.mode,
    ...(from ? [from] : []),
  ]);
  return r.changes > 0;
}

export const sampleId = (weekId: string, n: number) => `${weekId}-sample-${n}`;

/** The week's rows that have a script, any mode, newest first: a sample can show one of them again. */
export const weekScripts = (db: Db, week: string) =>
  db.all<Pick<VideoRow, "id" | "family" | "variant" | "script" | "repos">>("SELECT id, family, variant, script, repos FROM longform_videos WHERE week = ? AND script IS NOT NULL AND variant IS NOT NULL ORDER BY updated_at DESC LIMIT 10", [week]);

export interface PastVideo {
  family: string;
  variant: string;
  at: Date;
  repoIds: number[];
}

/** Videos of this mode that got made, newest first (what rotation and the repeat rule look at). Samples don't count. */
export async function pastVideos(db: Db, mode: LongMode, exceptId: string): Promise<PastVideo[]> {
  const rows = await db.all<Pick<VideoRow, "family" | "variant" | "publish_at" | "repos">>(
    "SELECT family, variant, publish_at, repos FROM longform_videos WHERE mode = ? AND id <> ? AND id NOT LIKE '%-sample-%' AND family IS NOT NULL AND status NOT IN ('WORKING', 'FAILED') ORDER BY publish_at DESC, id DESC LIMIT 60",
    [mode, exceptId],
  );
  return rows.map((r) => ({ family: r.family!, variant: r.variant ?? r.family!, at: new Date(r.publish_at), repoIds: (JSON.parse(r.repos) as { id: number }[]).map((x) => x.id) }));
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

export async function savePrices(db: Db, prices: readonly Price[]): Promise<void> {
  if (!prices.length) return;
  await db.batch(
    prices.map((p) => ({
      sql: "INSERT OR REPLACE INTO longform_prices (tool, day, plan, usd_month, billed, starts_at, url, quote, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params: [p.tool, p.fetchedAt.slice(0, 10), p.plan, p.usdMonth, p.billed, p.startsAt ? 1 : 0, p.url, p.quote, p.fetchedAt],
    })),
  );
}

// ---------------------------------------------------------------------------
// Teasers
// ---------------------------------------------------------------------------

export const teasersOf = (db: Db, videoId: string) => db.all<TeaserRow>("SELECT * FROM longform_teasers WHERE video_id = ? ORDER BY channel", [videoId]);

/** False when this video already has a teaser on the channel. */
export async function addTeaser(db: Db, t: Pick<TeaserRow, "video_id" | "channel" | "slot_at" | "status" | "caption" | "asset_id" | "note">, now: Date): Promise<boolean> {
  const iso = now.toISOString();
  const r = await db.run("INSERT OR IGNORE INTO longform_teasers (id, video_id, channel, slot_at, status, caption, asset_id, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
    `${t.video_id}:${t.channel}`,
    t.video_id,
    t.channel,
    t.slot_at,
    t.status,
    t.caption,
    t.asset_id,
    t.note?.slice(0, 500) ?? null,
    iso,
    iso,
  ]);
  return r.changes > 0;
}

export async function updateTeaser(db: Db, id: string, set: Partial<Pick<TeaserRow, "status" | "slot_at" | "buffer_post_id" | "link" | "note">>, now: Date, from?: TeaserStatus): Promise<boolean> {
  const names = Object.keys(set) as (keyof typeof set)[];
  const r = await db.run(`UPDATE longform_teasers SET ${names.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?${from ? " AND status = ?" : ""}`, [
    ...names.map((k) => (k === "note" ? (set.note?.slice(0, 500) ?? null) : (set[k] ?? null))),
    now.toISOString(),
    id,
    ...(from ? [from] : []),
  ]);
  return r.changes > 0;
}

// ---------------------------------------------------------------------------
// /latest
// ---------------------------------------------------------------------------

export interface LatestVideo {
  id: string;
  slotAt: string;
  title: string;
  youtubeId: string;
  repos: { id: number; fullName: string }[];
}

/** Live videos confirmed public. */
export async function publicVideosSince(db: Db, from: Date): Promise<LatestVideo[]> {
  const rows = await db.all<VideoRow>("SELECT * FROM longform_videos WHERE mode = 'live' AND status = 'PUBLIC' AND youtube_id IS NOT NULL AND publish_at >= ? ORDER BY publish_at DESC", [from.toISOString()]);
  return rows.map((r) => ({ id: r.id, slotAt: r.publish_at, title: r.title ?? "This week's video", youtubeId: r.youtube_id!, repos: JSON.parse(r.repos) as LatestVideo["repos"] }));
}
