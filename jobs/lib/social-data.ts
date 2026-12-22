/**
 * Carousel candidates from live data (I/O side of lib/social/select.ts):
 *  - order: the current Trending Today list, topped up from Trending Week (dailies), or the top
 *    gainers from Saturday 00:00 UK in star history (the recap);
 *  - repo details from D1, hidden repos (spam guard + blocklist) dropped by VISIBLE_REPO_SQL;
 *  - spam verdicts from the data-branch metadata cache when fresh, otherwise scored live with the
 *    real spam guard (D1's spam_checked_at isn't refreshed on unchanged verdicts, and the guard was
 *    silent in CI until Dec 2026 — the carousel never trusts a missing verdict).
 */
import { inClauseChunks } from "@/lib/db/limits";
import type { Db } from "@/lib/db/types";
import { VISIBLE_REPO_SQL } from "@/lib/site-data/hidden";
import type { Candidate } from "@/lib/social/select";
import { themeFit, type Theme } from "@/lib/social/themes";
import type { GitHub } from "./github";
import { verdictFromSignals, verdictIsFresh } from "./spam";
import { seriesGains, starsAt, type StarHistory } from "./star-history";
import type { MetaCache } from "./types";

export interface RepoRow {
  id: number;
  owner: string;
  name: string;
  description: string | null;
  summary: string | null;
  summary_source: "ai" | "template" | null;
  language: string | null;
  topics: string;
  stars: number;
  avatar_url: string | null;
  created_at: string | null;
  is_archived: number;
  is_fork: number;
  is_empty: number;
  allowed: number;
}

/** Visible repos by id (hidden ones are simply absent). */
export async function visibleRows(db: Db, ids: readonly number[]): Promise<Map<number, RepoRow>> {
  const out = new Map<number, RepoRow>();
  for (const chunk of inClauseChunks([...new Set(ids)])) {
    const rows = await db.all<RepoRow>(
      `SELECT id, owner, name, description, summary, summary_source, language, topics, stars, avatar_url, created_at,
              is_archived, is_fork, is_empty,
              EXISTS (SELECT 1 FROM repo_blocklist b WHERE b.action = 'allow' AND (b.full_name = repos.full_name OR b.repo_id = repos.id)) AS allowed
         FROM repos WHERE id IN (${chunk.map(() => "?").join(", ")}) AND ${VISIBLE_REPO_SQL}`,
      chunk,
    );
    for (const r of rows) out.set(r.id, r);
  }
  return out;
}

/**
 * Spam scores for `ids`: fresh cached verdicts first, the rest scored live (at most `liveLimit`).
 * Returns id -> score; ids missing from the map have no trustworthy verdict.
 */
export async function spamScores(
  ids: readonly number[],
  rows: ReadonlyMap<number, RepoRow>,
  cache: MetaCache,
  gh: GitHub | null,
  now: Date,
  liveLimit = 80,
  /** Scores already computed live in this run (avoids re-checking when the pool grows). */
  memo: Map<number, number> = new Map(),
): Promise<{ scores: Map<number, number>; live: number; errors: string[] }> {
  const scores = new Map<number, number>();
  const need: number[] = [];
  for (const id of ids) {
    const v = cache[id]?.spam;
    if (verdictIsFresh(v, now) && typeof v?.score === "number") scores.set(id, v.score);
    else if (memo.has(id)) scores.set(id, memo.get(id)!);
    else if (rows.has(id)) need.push(id);
  }
  const todo = need.slice(0, liveLimit);
  if (gh?.enabled && todo.length) {
    const sig = await gh.spamSignals(todo.map((id) => ({ id, fullName: `${rows.get(id)!.owner}/${rows.get(id)!.name}` })));
    for (const [id, s] of sig) {
      const score = verdictFromSignals(s, now).score;
      if (typeof score === "number") {
        scores.set(id, score);
        memo.set(id, score);
      }
    }
  }
  return { scores, live: todo.length, errors: gh ? [...gh.spamErrors] : [] };
}

function topics(json: string): string[] {
  try {
    const t = JSON.parse(json);
    return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function toCandidate(r: RepoRow, gained: number, spark: number[], score: number | undefined): Candidate {
  return {
    id: r.id,
    owner: r.owner,
    name: r.name,
    description: r.description,
    summary: r.summary,
    summarySource: r.summary_source,
    language: r.language,
    topics: topics(r.topics),
    stars: r.stars,
    gained,
    spark,
    avatarUrl: r.avatar_url,
    createdAt: r.created_at,
    isArchived: !!r.is_archived,
    isFork: !!r.is_fork,
    isEmpty: !!r.is_empty,
    hidden: false, // visibleRows() already dropped hidden repos
    allowed: !!r.allowed,
    spamScore: score ?? null,
    spamFresh: score !== undefined,
  };
}

/** Repo ids in Trending Today order, then Trending Week (top-up), deduplicated. */
export async function dailyOrder(db: Db): Promise<number[]> {
  const rows = await db.all<{ period: string; payload: string }>(
    "SELECT period, payload FROM rankings WHERE list_type = 'trending' AND language = 'all' AND period IN ('today', 'week')",
  );
  const ids = (p: string) => {
    try {
      return (JSON.parse(rows.find((r) => r.period === p)?.payload ?? "[]") as { id: number }[]).map((i) => i.id);
    } catch {
      return [];
    }
  };
  return [...new Set([...ids("today"), ...ids("week")])];
}

/** Stars gained between two instants from star history (null when the series doesn't cover it). */
export function windowGain(pts: StarHistory[string] | undefined, from: Date, to: Date, createdAt?: string | null): number | null {
  if (!pts?.length) return null;
  const a = starsAt(pts, from.getTime() / 1000, createdAt);
  const b = starsAt(pts, to.getTime() / 1000, createdAt);
  return a === null || b === null ? null : Math.max(0, Math.round(b - a));
}

/** Cumulative gains since `from`, every 12 h, ending at `to` (the recap sparkline). */
export function cumulativeSpark(pts: StarHistory[string] | undefined, from: Date, to: Date, createdAt?: string | null): number[] {
  if (!pts?.length) return [];
  const s0 = from.getTime() / 1000;
  const s1 = to.getTime() / 1000;
  const base = starsAt(pts, s0, createdAt) ?? 0;
  const out: number[] = [];
  for (let t = s0; t < s1; t += 43_200) out.push(Math.max(0, Math.round((starsAt(pts, t, createdAt) ?? base) - base)));
  out.push(Math.max(0, Math.round((starsAt(pts, s1, createdAt) ?? base) - base)));
  return out;
}

export interface CandidateSet {
  candidates: Candidate[];
  spamLive: number;
  spamErrors: string[];
}

/** Daily candidates, best first: 24h gains and 7-day spark from star history. */
export async function dailyCandidates(db: Db, hist: StarHistory, cache: MetaCache, gh: GitHub | null, now: Date, pool = 80, memo?: Map<number, number>): Promise<CandidateSet> {
  const order = (await dailyOrder(db)).slice(0, pool);
  const rows = await visibleRows(db, order);
  const ids = order.filter((id) => rows.has(id));
  const { scores, live, errors } = await spamScores(ids, rows, cache, gh, now, 80, memo);
  const candidates = ids.map((id) => {
    const r = rows.get(id)!;
    const g = hist[id] ? seriesGains(hist[id], now, r.created_at) : null;
    return toCandidate(r, g?.gains.today ?? 0, g?.spark ?? [], scores.get(id));
  });
  return { candidates, spamLive: live, spamErrors: errors };
}

export type GainingRow = RepoRow & { gained_24h: number; gained_7d: number };

/** Every visible repo gaining stars both today and this week, biggest 7-day gain first (one read per run). */
export async function gainingRows(db: Db): Promise<GainingRow[]> {
  return db.all<GainingRow>(
    `SELECT id, owner, name, description, summary, summary_source, language, topics, stars, avatar_url, created_at,
            is_archived, is_fork, is_empty, gained_24h, gained_7d,
            EXISTS (SELECT 1 FROM repo_blocklist b WHERE b.action = 'allow' AND (b.full_name = repos.full_name OR b.repo_id = repos.id)) AS allowed
       FROM repos
      WHERE gained_24h > 0 AND gained_7d > 0 AND is_archived = 0 AND is_fork = 0 AND is_empty = 0 AND ${VISIBLE_REPO_SQL}
      ORDER BY gained_7d DESC, id`,
  );
}

const themeRepo = (r: RepoRow) => ({
  owner: r.owner,
  name: r.name,
  description: r.description,
  summary: r.summary_source === "ai" ? r.summary : null,
  topics: topics(r.topics),
  stars: r.stars,
  createdAt: r.created_at,
});

/**
 * Theme candidates: repos that fit the theme (themeFit), those whose own text says so first, then
 * by 7-day gain, one repo per owner. `exclude` (posted recently) is dropped before spam scoring to save API calls.
 */
export async function themeCandidates(
  rows: readonly GainingRow[],
  theme: Theme,
  hist: StarHistory,
  cache: MetaCache,
  gh: GitHub | null,
  now: Date,
  opts: { pool: number; exclude: ReadonlySet<number>; memo?: Map<number, number> },
): Promise<CandidateSet> {
  const owners = new Set<string>();
  const fits = rows
    .filter((r) => !opts.exclude.has(r.id))
    .map((r) => {
      const g = hist[r.id] ? seriesGains(hist[r.id], now, r.created_at) : null;
      return { r, fit: themeFit(theme, themeRepo(r), now), today: g?.gains.today ?? r.gained_24h, spark: g?.spark ?? [] };
    })
    .filter((x) => x.fit > 0 && x.today > 0)
    .sort((a, b) => b.fit - a.fit || b.r.gained_7d - a.r.gained_7d)
    .filter((x) => !owners.has(x.r.owner.toLowerCase()) && !!owners.add(x.r.owner.toLowerCase()))
    .slice(0, opts.pool);
  const ids = fits.map((x) => x.r.id);
  const { scores, live, errors } = await spamScores(ids, new Map(fits.map((x) => [x.r.id, x.r])), cache, gh, now, 80, opts.memo);
  return { candidates: fits.map((x) => toCandidate(x.r, x.today, x.spark, scores.get(x.r.id))), spamLive: live, spamErrors: errors };
}

/** Recap candidates: top gainers between `from` (Saturday 00:00 UK) and `to`. */
export async function weeklyCandidates(db: Db, hist: StarHistory, cache: MetaCache, gh: GitHub | null, from: Date, to: Date, pool = 80, memo?: Map<number, number>): Promise<CandidateSet> {
  const ranked = Object.keys(hist)
    .map((k) => ({ id: Number(k), gained: windowGain(hist[k], from, to) ?? 0 }))
    .filter((x) => x.gained > 0)
    .sort((a, b) => b.gained - a.gained || a.id - b.id)
    .slice(0, pool);
  const rows = await visibleRows(
    db,
    ranked.map((x) => x.id),
  );
  const kept = ranked.filter((x) => rows.has(x.id));
  const { scores, live, errors } = await spamScores(
    kept.map((x) => x.id),
    rows,
    cache,
    gh,
    to,
    80,
    memo,
  );
  const candidates = kept.map((x) => {
    const r = rows.get(x.id)!;
    return toCandidate(r, windowGain(hist[x.id], from, to, r.created_at) ?? x.gained, cumulativeSpark(hist[x.id], from, to, r.created_at), scores.get(x.id));
  });
  return { candidates, spamLive: live, spamErrors: errors };
}
