/**
 * social_posts access (migrations/0004_social.sql). Every generated post is stored here, so no
 * repo is reposted within the repeat window and a slot is never generated twice.
 */
import type { Db } from "@/lib/db/types";
import type { PostedRepo } from "./select";
import type { PostKind } from "./types";

export type PostStatus = "generated" | "pushed" | "published" | "skipped" | "failed" | "missed";

export interface PostRow {
  id: string;
  kind: PostKind;
  slotAt: string;
  status: PostStatus;
  repos: { id: number; fullName: string }[];
  caption: string | null;
  copySource: "ai" | "template" | null;
  slideUrls: string[];
  bufferIds: Record<string, string>;
  error: string | null;
  meta: Record<string, unknown>;
}

interface RawRow {
  id: string;
  kind: PostKind;
  slot_at: string;
  status: PostStatus;
  repos: string;
  caption: string | null;
  copy_source: "ai" | "template" | null;
  slide_urls: string;
  buffer_ids: string;
  error: string | null;
  meta: string | null;
}

const parse = <T>(s: string | null, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

const fromRaw = (r: RawRow): PostRow => ({
  id: r.id,
  kind: r.kind,
  slotAt: r.slot_at,
  status: r.status,
  repos: parse(r.repos, []),
  caption: r.caption,
  copySource: r.copy_source,
  slideUrls: parse(r.slide_urls, []),
  bufferIds: parse(r.buffer_ids, {}),
  error: r.error,
  meta: parse(r.meta, {}),
});

const COLS = "id, kind, slot_at, status, repos, caption, copy_source, slide_urls, buffer_ids, error, meta";

export async function getPost(db: Db, id: string): Promise<PostRow | null> {
  const r = await db.first<RawRow>(`SELECT ${COLS} FROM social_posts WHERE id = ?`, [id]);
  return r ? fromRaw(r) : null;
}

/** Posts with slot_at in [from, to), oldest first. */
export async function postsBetween(db: Db, from: Date, to: Date): Promise<PostRow[]> {
  const rows = await db.all<RawRow>(`SELECT ${COLS} FROM social_posts WHERE slot_at >= ? AND slot_at < ? ORDER BY slot_at`, [
    from.toISOString(),
    to.toISOString(),
  ]);
  return rows.map(fromRaw);
}

/** Statuses whose repos count as "posted" for the repeat rule (planned or out). */
export const COUNTS_AS_POSTED: readonly PostStatus[] = ["generated", "pushed", "published"];

/** Repos posted (or about to be) around `at`, for excludedIds(). `ukDayOf` maps a slot to its UK day. */
export async function postedHistory(db: Db, at: Date, repeatDays: number, ukDayOf: (d: Date) => string): Promise<PostedRepo[]> {
  const from = new Date(at.getTime() - (repeatDays + 1) * 86_400_000);
  const to = new Date(at.getTime() + 2 * 86_400_000);
  const out: PostedRepo[] = [];
  for (const p of await postsBetween(db, from, to)) {
    if (!COUNTS_AS_POSTED.includes(p.status)) continue;
    const slotAt = new Date(p.slotAt);
    for (const r of p.repos) out.push({ repoId: r.id, slotAt, kind: p.kind, ukDay: ukDayOf(slotAt) });
  }
  return out;
}

export interface NewPost {
  id: string;
  kind: PostKind;
  slotAt: Date;
  status: PostStatus;
  repos?: { id: number; fullName: string }[];
  caption?: string | null;
  copySource?: "ai" | "template" | null;
  slideUrls?: string[];
  error?: string | null;
  meta?: Record<string, unknown>;
}

/** Inserts a post; never overwrites an existing slot (returns false if it already exists). */
export async function insertPost(db: Db, p: NewPost, now = new Date()): Promise<boolean> {
  const r = await db.run(
    `INSERT INTO social_posts (id, kind, slot_at, status, repos, caption, copy_source, slide_urls, buffer_ids, error, meta, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    [
      p.id,
      p.kind,
      p.slotAt.toISOString(),
      p.status,
      JSON.stringify(p.repos ?? []),
      p.caption ?? null,
      p.copySource ?? null,
      JSON.stringify(p.slideUrls ?? []),
      p.error ?? null,
      JSON.stringify(p.meta ?? {}),
      now.toISOString(),
      now.toISOString(),
    ],
  );
  return r.changes > 0;
}

export interface PostUpdate {
  status?: PostStatus;
  bufferIds?: Record<string, string>;
  error?: string | null;
  meta?: Record<string, unknown>;
}

/** Updates status / Buffer ids / error. `expect` guards against racing a skip-post. */
export async function updatePost(db: Db, id: string, u: PostUpdate, opts: { expect?: PostStatus[]; now?: Date } = {}): Promise<boolean> {
  const sets: string[] = ["updated_at = ?"];
  const params: (string | null)[] = [(opts.now ?? new Date()).toISOString()];
  const set = (col: string, v: string | null) => {
    sets.push(`${col} = ?`);
    params.push(v);
  };
  if (u.status) set("status", u.status);
  if (u.bufferIds) set("buffer_ids", JSON.stringify(u.bufferIds));
  if (u.error !== undefined) set("error", u.error ? u.error.slice(0, 2000) : null);
  if (u.meta) set("meta", JSON.stringify(u.meta));
  let where = "id = ?";
  params.push(id);
  if (opts.expect?.length) {
    where += ` AND status IN (${opts.expect.map(() => "?").join(", ")})`;
    params.push(...opts.expect);
  }
  const r = await db.run(`UPDATE social_posts SET ${sets.join(", ")} WHERE ${where}`, params);
  return r.changes > 0;
}
