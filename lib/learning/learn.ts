/**
 * Scores -> weights (pure). A carousel counts once, with the average of its Instagram and TikTok
 * scores. A theme or hook style needs MIN_SAMPLES posts, and MIN_QUALIFIED of them must have that,
 * before any weight leaves 1. Weights move slowly and never reach zero.
 */
import { HOOK_STYLES } from "./hooks";
import type { LearnPost, Platform } from "./types";

const DAY = 86_400_000;
export const LEARN_DAYS = 120;
export const MIN_AGE_MS = 2 * DAY;
export const MIN_SAMPLES = 3;
export const MIN_QUALIFIED = { theme: 3, hook: 2 } as const;
export const DAILY_CAP = 0.1;
export const WEEKLY_CAP = 0.25;
export const MIN_WEIGHT = 0.25;
export const MAX_WEIGHT = 3;
export type Dim = "theme" | "hook";

export interface Unit {
  postId: string;
  theme: string | null;
  hookStyle: string | null;
  score: number;
}

const settled = (p: LearnPost, now: Date) => {
  const age = now.getTime() - Date.parse(p.sentAt);
  return p.score !== null && age >= MIN_AGE_MS && age <= LEARN_DAYS * DAY;
};

/** Posts old enough to learn from, one per post id (its platforms averaged). */
export function units(posts: readonly LearnPost[], now: Date, type: "carousel" | "reel" = "carousel"): Unit[] {
  const by = new Map<string, LearnPost[]>();
  for (const p of posts) if (p.type === type && settled(p, now)) by.set(p.postId, [...(by.get(p.postId) ?? []), p]);
  return [...by].map(([postId, ps]) => ({ postId, theme: ps[0].features.theme, hookStyle: ps[0].features.hookStyle, score: ps.reduce((n, p) => n + p.score!, 0) / ps.length }));
}

export interface GroupStat {
  key: string;
  samples: number;
  average: number;
}

/** Average score per key, best first. */
export function groupStats(items: readonly { key: string | null; score: number }[], min = MIN_SAMPLES): GroupStat[] {
  const by = new Map<string, number[]>();
  for (const i of items) if (i.key) by.set(i.key, [...(by.get(i.key) ?? []), i.score]);
  return [...by]
    .map(([key, v]) => ({ key, samples: v.length, average: Math.round(v.reduce((a, b) => a + b, 0) / v.length) }))
    .filter((g) => g.samples >= min)
    .sort((a, b) => b.average - a.average || b.samples - a.samples || a.key.localeCompare(b.key));
}

/** Themes (or reel topics) per platform with enough posts, for the report and the brief. */
export function platformStats(posts: readonly LearnPost[], platform: Platform, now: Date, by: "theme" | "hookStyle", type?: LearnPost["type"]): GroupStat[] {
  return groupStats(posts.filter((p) => p.platform === platform && settled(p, now) && (type ? p.type === type : p.type !== "story" && p.type !== "recap")).map((p) => ({ key: p.features[by], score: p.score! })));
}

export interface WeightRow {
  day: string;
  dim: Dim;
  key: string;
  weight: number;
  samples: number;
  reason: string;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const daysBefore = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);

/**
 * Today's weights. `history`: earlier rows (any order). Changes are measured from the last weight of
 * an earlier day, so running twice on one day can't move a weight twice.
 */
export function nextWeights(o: { units: readonly Unit[]; history: readonly WeightRow[]; day: string; themes: readonly string[]; trending: string }): WeightRow[] {
  const out: WeightRow[] = [];
  const weekAgo = daysBefore(o.day, 7);
  const dims: { dim: Dim; keys: readonly string[]; items: { key: string | null; score: number }[] }[] = [
    { dim: "theme", keys: o.themes, items: o.units.map((u) => ({ key: u.theme, score: u.score })) },
    // Trending Today has its own fixed hook rules: only the other themes' hooks can be steered.
    { dim: "hook", keys: HOOK_STYLES, items: o.units.filter((u) => u.theme !== o.trending).map((u) => ({ key: u.hookStyle, score: u.score })) },
  ];
  for (const { dim, keys, items } of dims) {
    const stats = new Map(groupStats(items, 1).map((s) => [s.key, s]));
    const enough = keys.filter((k) => (stats.get(k)?.samples ?? 0) >= MIN_SAMPLES).length >= MIN_QUALIFIED[dim];
    for (const key of keys) {
      const s = stats.get(key);
      const n = s?.samples ?? 0;
      const trusted = enough && n >= MIN_SAMPLES;
      const target = trusted ? clamp(1 + (s!.average / 100 - 1) * (n / (n + MIN_SAMPLES)), MIN_WEIGHT, MAX_WEIGHT) : 1;
      const past = o.history.filter((h) => h.dim === dim && h.key === key && h.day < o.day).sort((a, b) => b.day.localeCompare(a.day));
      const last = past[0]?.weight ?? 1;
      const week = past.find((h) => h.day <= weekAgo)?.weight ?? 1;
      const weekly = clamp(target, week * (1 - WEEKLY_CAP), week * (1 + WEEKLY_CAP));
      const weight = clamp(clamp(weekly, last * (1 - DAILY_CAP), last * (1 + DAILY_CAP)), MIN_WEIGHT, MAX_WEIGHT);
      const why = !n ? "no posts yet" : !trusted ? `${n} post${n === 1 ? "" : "s"}, not enough to compare` : `${n} posts, average ${s!.average}`;
      const capped = Math.abs(weight - target) > 1e-9 ? ", change capped" : "";
      out.push({ day: o.day, dim, key, weight, samples: n, reason: `${why}${capped}` });
    }
  }
  return out;
}

/** Weights that moved since the last earlier day. */
export function weightChanges(rows: readonly WeightRow[], history: readonly WeightRow[]): { dim: Dim; key: string; from: number; to: number; why: string }[] {
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return rows.flatMap((r) => {
    const past = history.filter((h) => h.dim === r.dim && h.key === r.key && h.day < r.day).sort((a, b) => b.day.localeCompare(a.day))[0];
    const from = past?.weight ?? 1;
    return Math.abs(from - r.weight) < 0.005 ? [] : [{ dim: r.dim, key: r.key, from: r2(from), to: r2(r.weight), why: r.reason }];
  });
}
