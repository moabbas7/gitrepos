/**
 * launch_posts and promo_stories (migrations/0006_extras.sql), written by jobs/extras.ts, and
 * channel_posts (0007), written by lib/channels. All follow the same life cycle, so they share these
 * functions.
 */
import type { Db, SqlValue } from "@/lib/db/types";

export type ExtrasMode = "dry-run" | "live";
export type ExtrasStatus = "PREPARING" | "IN_FLIGHT" | "CHECK" | "DRY_RUN" | "SCHEDULED" | "PUBLISHED" | "FAILED" | "NEEDS_REVIEW" | "ERROR" | "SKIPPED";
export type ExtrasTable = "launch_posts" | "promo_stories" | "channel_posts";

/** Tries before a failed (never created) post is given up. */
export const MAX_ATTEMPTS = 5;
/** A PREPARING / IN_FLIGHT row this old was left by a crashed run. */
export const STALE_MS = 30 * 60_000;

/** What all three tables have. */
export interface BaseRow {
  id: string;
  mode: ExtrasMode;
  date_uk: string;
  slot_at: string;
  status: ExtrasStatus;
  buffer_post_id: string | null;
  link: string | null;
  note: string | null;
  attempts: number;
  updated_at: string;
}

export interface ExtrasRow extends BaseRow {
  slide_urls: string;
}

export interface LaunchRow extends ExtrasRow {
  launch_key: string;
  company: string;
  product: string;
  title: string;
  source_url: string;
  source_label: string;
  caption: string | null;
  repos: string;
}

export interface ChannelRow extends BaseRow {
  post_id: string;
  channel: "tiktok" | "youtube";
  kind: "daily" | "weekly" | "launch" | "reel";
  title: string | null;
  caption: string | null;
  media: number;
  /** buffer: sent through Buffer (buffer_post_id). youtube: a Short uploaded with the YouTube API (youtube_id). */
  via: "buffer" | "youtube";
  youtube_id: string | null;
}

export const getExtra = <T extends BaseRow>(db: Db, table: ExtrasTable, id: string, mode: ExtrasMode) =>
  db.first<T>(`SELECT * FROM ${table} WHERE id = ? AND mode = ?`, [id, mode]);

/** May this row be prepared (again)? Only if nothing can have been created in Buffer. */
export function reclaimable(r: Pick<BaseRow, "status" | "attempts" | "updated_at">, now: Date): boolean {
  if (r.attempts >= MAX_ATTEMPTS) return false;
  return r.status === "FAILED" || (r.status === "PREPARING" && now.getTime() - Date.parse(r.updated_at) > STALE_MS);
}

/** Inserts the row as PREPARING, or takes over a reclaimable one. False: someone else has it / it's done. */
export async function claimExtra(db: Db, table: ExtrasTable, row: Record<string, SqlValue> & { id: string; mode: ExtrasMode }, now: Date): Promise<boolean> {
  const iso = now.toISOString();
  const cols = { ...row, status: "PREPARING", created_at: iso, updated_at: iso };
  const names = Object.keys(cols);
  const ins = await db.run(`INSERT OR IGNORE INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, Object.values(cols));
  if (ins.changes > 0) return true;
  const old = await getExtra(db, table, row.id, row.mode);
  if (!old || !reclaimable(old, now)) return false;
  const set = Object.keys(row).filter((k) => k !== "id" && k !== "mode");
  const upd = await db.run(
    `UPDATE ${table} SET ${set.map((k) => `${k} = ?`).join(", ")}, status = 'PREPARING', note = NULL, attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND mode = ? AND status = ? AND updated_at = ?`,
    [...set.map((k) => row[k]), iso, row.id, row.mode, old.status, old.updated_at],
  );
  return upd.changes > 0;
}

export async function updateExtra(
  db: Db,
  table: ExtrasTable,
  key: { id: string; mode: ExtrasMode },
  set: Partial<Pick<LaunchRow, "status" | "buffer_post_id" | "link" | "note" | "slide_urls" | "caption"> & Pick<ChannelRow, "title" | "media" | "youtube_id">>,
  now: Date,
): Promise<void> {
  const names = Object.keys(set) as (keyof typeof set)[];
  await db.run(`UPDATE ${table} SET ${names.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND mode = ?`, [
    ...names.map((k) => (k === "note" ? (set.note?.slice(0, 500) ?? null) : (set[k] ?? null))),
    now.toISOString(),
    key.id,
    key.mode,
  ]);
}

/** Live rows whose result in Buffer is still open (last 3 days). */
export const openExtras = <T extends BaseRow = ExtrasRow>(db: Db, table: ExtrasTable, now: Date) =>
  db.all<T>(`SELECT * FROM ${table} WHERE mode = 'live' AND status IN ('SCHEDULED', 'CHECK', 'IN_FLIGHT') AND slot_at >= ? ORDER BY slot_at`, [
    new Date(now.getTime() - 3 * 86_400_000).toISOString(),
  ]);

/** YouTube Shorts of reels that YouTube has public (lib/channels/shorts.ts), for /latest: folder -> video id. */
export async function publicShorts(db: Db, from: Date): Promise<Map<string, string>> {
  const rows = await db.all<{ post_id: string; youtube_id: string }>(
    "SELECT post_id, youtube_id FROM channel_posts WHERE channel = 'youtube' AND kind = 'reel' AND mode = 'live' AND status = 'PUBLISHED' AND youtube_id IS NOT NULL AND slot_at >= ?",
    [from.toISOString()],
  );
  return new Map(rows.map((r) => [r.post_id, r.youtube_id]));
}

/** Live launch posts on or going to Instagram, for /latest. */
export const liveLaunchesBetween = (db: Db, from: Date, to: Date) =>
  db.all<LaunchRow>(
    "SELECT * FROM launch_posts WHERE mode = 'live' AND status IN ('SCHEDULED', 'PUBLISHED') AND slot_at >= ? AND slot_at < ? ORDER BY slot_at",
    [from.toISOString(), to.toISOString()],
  );
