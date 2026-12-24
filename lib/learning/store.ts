/** The learn_* tables (migrations/0008_learning.sql). Nothing else is written by the learner. */
import type { Db } from "@/lib/db/types";
import type { WeightRow } from "./learn";
import type { Features, LearnPost, Metrics, Platform, PostType } from "./types";

const DAY = 86_400_000;

export async function saveCollected(db: Db, posts: readonly LearnPost[], day: string, now: Date): Promise<void> {
  const iso = now.toISOString();
  await db.batch(
    posts.flatMap((p) => [
      {
        sql: `INSERT INTO learn_posts (buffer_post_id, post_id, platform, type, sent_at, features, metrics, metrics_updated_at, score, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
              ON CONFLICT (buffer_post_id) DO UPDATE SET sent_at = excluded.sent_at, features = excluded.features, metrics = COALESCE(excluded.metrics, metrics),
                metrics_updated_at = CASE WHEN excluded.metrics IS NULL THEN metrics_updated_at ELSE excluded.metrics_updated_at END, updated_at = excluded.updated_at`,
        params: [p.bufferId, p.postId, p.platform, p.type, p.sentAt, JSON.stringify(p.features), p.metrics ? JSON.stringify(p.metrics) : null, p.metricsUpdatedAt, iso],
      },
      ...(p.metrics
        ? [
            {
              sql: "INSERT OR REPLACE INTO learn_snapshots (buffer_post_id, day, platform, metrics, metrics_updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
              params: [p.bufferId, day, p.platform, JSON.stringify(p.metrics), p.metricsUpdatedAt, iso],
            },
          ]
        : []),
    ]),
  );
}

export async function loadPosts(db: Db, now: Date, days: number): Promise<LearnPost[]> {
  const rows = await db.all<{ buffer_post_id: string; post_id: string; platform: Platform; type: PostType; sent_at: string; features: string; metrics: string | null; metrics_updated_at: string | null; score: number | null }>(
    "SELECT buffer_post_id, post_id, platform, type, sent_at, features, metrics, metrics_updated_at, score FROM learn_posts WHERE sent_at >= ? ORDER BY sent_at",
    [new Date(now.getTime() - days * DAY).toISOString()],
  );
  return rows.map((r) => ({
    bufferId: r.buffer_post_id,
    postId: r.post_id,
    platform: r.platform,
    type: r.type,
    sentAt: r.sent_at,
    features: JSON.parse(r.features) as Features,
    metrics: r.metrics ? (JSON.parse(r.metrics) as Metrics) : null,
    metricsUpdatedAt: r.metrics_updated_at,
    score: r.score,
  }));
}

export const saveScores = (db: Db, before: readonly LearnPost[], after: readonly LearnPost[]) => {
  const old = new Map(before.map((p) => [p.bufferId, p.score]));
  return db.batch(after.filter((p) => old.get(p.bufferId) !== p.score).map((p) => ({ sql: "UPDATE learn_posts SET score = ? WHERE buffer_post_id = ?", params: [p.score, p.bufferId] })));
};

/** Weights of the last 3 weeks before `day` (enough for the daily and weekly caps). */
export async function weightHistory(db: Db, day: string): Promise<WeightRow[]> {
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - 21 * DAY).toISOString().slice(0, 10);
  const recent = await db.all<WeightRow>("SELECT day, dim, key, weight, samples, reason FROM learn_weights WHERE day >= ? AND day < ?", [from, day]);
  if (recent.length) return recent;
  // After a long pause: the last weights there are.
  return db.all<WeightRow>("SELECT day, dim, key, weight, samples, reason FROM learn_weights WHERE day = (SELECT MAX(day) FROM learn_weights WHERE day < ?)", [day]);
}

export const saveWeights = (db: Db, rows: readonly WeightRow[]) =>
  db.batch(rows.map((r) => ({ sql: "INSERT OR REPLACE INTO learn_weights (day, dim, key, weight, samples, reason) VALUES (?, ?, ?, ?, ?, ?)", params: [r.day, r.dim, r.key, r.weight, r.samples, r.reason] })));

export type ReportStatus = "ok" | "partial" | "failed";

export const saveReport = (db: Db, day: string, status: ReportStatus, pub: unknown, priv: unknown, now: Date) =>
  db.run("INSERT OR REPLACE INTO learn_reports (day, status, public, private, updated_at) VALUES (?, ?, ?, ?, ?)", [day, status, JSON.stringify(pub), JSON.stringify(priv), now.toISOString()]);

// ---------------------------------------------------------------------------
// Workbook backups
// ---------------------------------------------------------------------------

export const KEEP_BACKUPS = 7;
/** The D1 client sends at most 900 KB per request. */
const PART = 600_000;

export async function saveBackup(db: Db, id: string, bytes: Buffer): Promise<void> {
  const b64 = bytes.toString("base64");
  for (let i = 0; i * PART < b64.length; i++) await db.run("INSERT OR REPLACE INTO learn_log_backups (id, part, data) VALUES (?, ?, ?)", [id, i, b64.slice(i * PART, (i + 1) * PART)]);
}

export const dropBackup = async (db: Db, id: string) => void (await db.run("DELETE FROM learn_log_backups WHERE id = ?", [id]));

export const pruneBackups = async (db: Db) =>
  void (await db.run("DELETE FROM learn_log_backups WHERE id NOT IN (SELECT DISTINCT id FROM learn_log_backups ORDER BY id DESC LIMIT ?)", [KEEP_BACKUPS]));

export const listBackups = async (db: Db) => (await db.all<{ id: string }>("SELECT DISTINCT id FROM learn_log_backups ORDER BY id DESC")).map((r) => r.id);

export async function loadBackup(db: Db, id: string): Promise<Buffer | null> {
  const rows = await db.all<{ data: string }>("SELECT data FROM learn_log_backups WHERE id = ? ORDER BY part", [id]);
  return rows.length ? Buffer.from(rows.map((r) => r.data).join(""), "base64") : null;
}
