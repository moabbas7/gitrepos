/** The competitor_* tables (migrations/0009_competitors.sql). Nothing else is written here. */
import type { Db } from "@/lib/db/types";
import type { CompetitorPost, ReadRow } from "./types";

const DAY = 86_400_000;
export const KEEP_DAYS = 90;
export const daysBefore = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);

/** Marks the sources as being read today; returns those nobody has tried yet today. */
export async function claimReads(db: Db, day: string, sources: readonly string[], now: Date): Promise<string[]> {
  const out: string[] = [];
  for (const s of sources) {
    const r = await db.run("INSERT OR IGNORE INTO competitor_reads (day, source, status, updated_at) VALUES (?, ?, 'started', ?)", [day, s, now.toISOString()]);
    if (r.changes) out.push(s);
  }
  return out;
}

export async function readsOf(db: Db, day: string): Promise<ReadRow[]> {
  return db.all<ReadRow>("SELECT source, status, method, posts, followers, reason FROM competitor_reads WHERE day = ?", [day]);
}

export const saveRead = (db: Db, day: string, r: ReadRow, now: Date) =>
  db.run("INSERT OR REPLACE INTO competitor_reads (day, source, status, method, posts, followers, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [day, r.source, r.status, r.method, r.posts, r.followers, r.reason, now.toISOString()]);

export const savePosts = (db: Db, posts: readonly CompetitorPost[]) =>
  db.batch(
    posts.map((p) => ({
      sql: "INSERT OR REPLACE INTO competitor_posts (account, shortcode, day, type, posted_at, caption, views, likes, comments, hashtags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      params: [p.account, p.shortcode, p.day, p.type, p.postedAt, p.caption, p.views, p.likes, p.comments, JSON.stringify(p.hashtags)],
    })),
  );

/** Every post of the last 90 days with its newest numbers. */
export async function latestPosts(db: Db, day: string): Promise<CompetitorPost[]> {
  const rows = await db.all<Omit<CompetitorPost, "hashtags" | "postedAt"> & { posted_at: string; hashtags: string }>(
    `SELECT p.* FROM competitor_posts p
       JOIN (SELECT account, shortcode, MAX(day) AS day FROM competitor_posts GROUP BY account, shortcode) l USING (account, shortcode, day)
      WHERE p.posted_at >= ? ORDER BY p.posted_at DESC`,
    [daysBefore(day, KEEP_DAYS)],
  );
  return rows.map(({ posted_at, hashtags, ...r }) => ({ ...r, postedAt: posted_at, hashtags: JSON.parse(hashtags) as string[] }));
}

export const saveSiteRepos = (db: Db, day: string, source: string, repos: readonly string[]) =>
  db.batch([
    { sql: "DELETE FROM competitor_repos WHERE day = ? AND source = ?", params: [day, source] },
    ...repos.map((r, i) => ({ sql: "INSERT INTO competitor_repos (day, source, rank, full_name) VALUES (?, ?, ?, ?)", params: [day, source, i + 1, r] })),
  ]);

/** Repos on the trending page in the last week, the most days first. */
export async function siteRepos(db: Db, day: string): Promise<string[]> {
  const rows = await db.all<{ full_name: string }>("SELECT full_name FROM competitor_repos WHERE day > ? GROUP BY full_name ORDER BY COUNT(*) DESC, MIN(rank), full_name", [daysBefore(day, 7)]);
  return rows.map((r) => r.full_name);
}

export const saveAnalysis = (db: Db, day: string, brief: string, data: unknown, now: Date) =>
  db.run("INSERT OR REPLACE INTO competitor_analysis (day, brief, data, updated_at) VALUES (?, ?, ?, ?)", [day, brief, JSON.stringify(data), now.toISOString()]);

export const loadBrief = async (db: Db, day: string) => (await db.first<{ brief: string }>("SELECT brief FROM competitor_analysis WHERE day = ?", [day]))?.brief ?? null;

export async function pruneCompetitors(db: Db, day: string): Promise<void> {
  const before = daysBefore(day, KEEP_DAYS);
  await db.batch(["competitor_reads", "competitor_posts", "competitor_repos", "competitor_analysis"].map((t) => ({ sql: `DELETE FROM ${t} WHERE day < ?`, params: [before] })));
}
