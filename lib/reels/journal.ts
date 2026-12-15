/**
 * The reels journal (migrations/0005_reels.sql): durable publishing state, one row per
 * (folder, Buffer channel, mode). Inserting the row is the lock: INSERT OR IGNORE, and whoever
 * inserted it owns the slot. The producer's workbook is never written.
 */
import { createHash } from "node:crypto";
import type { Db, SqlValue } from "@/lib/db/types";

export type ReelsMode = "dry-run" | "draft" | "live";
export type JournalStatus = "IN_FLIGHT" | "CHECK" | "DRY_RUN" | "DRAFTED" | "SCHEDULED" | "PUBLISHED" | "NEEDS_REVIEW" | "FAILED" | "ERROR" | "SKIPPED";
/** Outcome unknown: the channel stops until reconciled or resolved by Mir. */
export const UNRESOLVED: readonly JournalStatus[] = ["IN_FLIGHT", "CHECK"];

export interface JournalRow {
  folder: string;
  channelId: string;
  mode: ReelsMode;
  dateUk: string;
  slot: string;
  slotAt: string | null;
  status: JournalStatus;
  assetId: string | null;
  captionSha256: string | null;
  bufferPostId: string | null;
  repoUrl: string | null;
  title: string | null;
  thumbnailUrl: string | null;
  commentKeyword: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

const COLS: Record<keyof JournalRow, string> = {
  folder: "folder",
  channelId: "channel_id",
  mode: "mode",
  dateUk: "date_uk",
  slot: "slot",
  slotAt: "slot_at",
  status: "status",
  assetId: "asset_id",
  captionSha256: "caption_sha256",
  bufferPostId: "buffer_post_id",
  repoUrl: "repo_url",
  title: "title",
  thumbnailUrl: "thumbnail_url",
  commentKeyword: "comment_keyword",
  note: "note",
  createdAt: "created_at",
  updatedAt: "updated_at",
};
const SELECT = `SELECT ${Object.entries(COLS)
  .map(([k, c]) => `${c} AS "${k}"`)
  .join(", ")} FROM reels_journal`;

export type JournalKey = Pick<JournalRow, "folder" | "channelId" | "mode">;
export type NewRow = Omit<JournalRow, "createdAt" | "updatedAt" | "assetId" | "captionSha256" | "bufferPostId" | "repoUrl" | "title" | "thumbnailUrl" | "commentKeyword" | "note" | "slotAt"> &
  Partial<Pick<JournalRow, "assetId" | "captionSha256" | "bufferPostId" | "repoUrl" | "title" | "thumbnailUrl" | "commentKeyword" | "note" | "slotAt">>;

/** Inserts the row unless one exists for the key. True if this call inserted it (owns it). */
export async function insertRow(db: Db, row: NewRow, now: Date): Promise<boolean> {
  const full: JournalRow = {
    slotAt: null,
    assetId: null,
    captionSha256: null,
    bufferPostId: null,
    repoUrl: null,
    title: null,
    thumbnailUrl: null,
    commentKeyword: null,
    note: null,
    ...row,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  const keys = Object.keys(COLS) as (keyof JournalRow)[];
  const r = await db.run(
    `INSERT OR IGNORE INTO reels_journal (${keys.map((k) => COLS[k]).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    keys.map((k) => (full[k] ?? null) as SqlValue),
  );
  return r.changes > 0;
}

export async function updateRow(db: Db, key: JournalKey, patch: Partial<Omit<JournalRow, keyof JournalKey | "createdAt" | "updatedAt">>, now: Date): Promise<void> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  const sets = [...keys.map((k) => `${COLS[k]} = ?`), "updated_at = ?"];
  const vals = [...keys.map((k) => (patch[k] ?? null) as SqlValue), now.toISOString()];
  await db.run(`UPDATE reels_journal SET ${sets.join(", ")} WHERE folder = ? AND channel_id = ? AND mode = ?`, [...vals, key.folder, key.channelId, key.mode]);
}

export const getRow = (db: Db, k: JournalKey) => db.first<JournalRow>(`${SELECT} WHERE folder = ? AND channel_id = ? AND mode = ?`, [k.folder, k.channelId, k.mode]);

/** Rows already recorded for a slot in this mode (any folder, incl. SKIPPED "none:…"). */
export const slotRows = (db: Db, dateUk: string, slot: string, mode: ReelsMode) =>
  db.all<JournalRow>(`${SELECT} WHERE date_uk = ? AND slot = ? AND mode = ? ORDER BY created_at`, [dateUk, slot, mode]);

export const channelRows = (db: Db, channelId: string, mode: ReelsMode, statuses: readonly JournalStatus[]) =>
  db.all<JournalRow>(`${SELECT} WHERE channel_id = ? AND mode = ? AND status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at`, [channelId, mode, ...statuses]);

/** Live reels on Instagram or scheduled to be, for /latest. */
export const liveReelsBetween = (db: Db, from: Date, to: Date) =>
  db.all<JournalRow>(`${SELECT} WHERE mode = 'live' AND status IN ('SCHEDULED', 'PUBLISHED') AND slot_at >= ? AND slot_at <= ? ORDER BY slot_at DESC`, [from.toISOString(), to.toISOString()]);

/** The folder value for a slot skipped with no READY row at all. */
export const noneFolder = (dateUk: string, slot: string) => `none:${dateUk}:${slot}`;

/** SQL Mir can run to settle a CHECK row by hand (shown in the job summary). */
export function resolveSql(k: JournalKey, status: "SCHEDULED" | "DRAFTED" | "FAILED", postId?: string): string {
  const id = postId ? `, buffer_post_id = '${postId}'` : "";
  return `npx wrangler d1 execute gitrepos --remote --command "UPDATE reels_journal SET status = '${status}'${id}, note = 'resolved by Mir' WHERE folder = '${k.folder}' AND channel_id = '${k.channelId}' AND mode = '${k.mode}'"`;
}
