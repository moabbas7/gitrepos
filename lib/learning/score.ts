/**
 * One score per post per platform (pure). 100 = typical for that platform at the time.
 *  - Every count is scaled to what the post should reach in the end (AGE_CURVE), so a two-day-old
 *    post can be compared with a two-week-old one.
 *  - It is then divided by the median of the platform's posts of the same type from the 30 days
 *    before it, so follower growth doesn't lift newer posts. With under 5 of those, posts within 30
 *    days either side count, then all types.
 *  - Ratios are smoothed (tiny counts) and capped at 4x either way (one viral post).
 * A part the network doesn't report is left out and its share spread over the others.
 */
import type { LearnPost, MetricName, Metrics, Platform } from "./types";

const DAY = 86_400_000;
const WINDOW = 30 * DAY;
export const MIN_PEERS = 5;
export const SHARES = { engage: 0.35, watch: 0.25, follows: 0.2, comments: 0.2 } as const;
const CAP = 2; // log2: 4x

/** Share of a post's final numbers it has after so many days. */
export const AGE_CURVE: Record<Platform, readonly (readonly [number, number])[]> = {
  instagram: [[0, 0.3], [1, 0.6], [2, 0.75], [3, 0.82], [7, 0.92], [14, 0.97], [30, 1]],
  tiktok: [[0, 0.3], [1, 0.6], [2, 0.75], [3, 0.82], [7, 0.92], [14, 0.97], [30, 1]],
  youtube: [[0, 0.2], [1, 0.4], [2, 0.5], [3, 0.58], [7, 0.72], [14, 0.83], [30, 0.93], [90, 1]],
};

export function reached(platform: Platform, ageDays: number): number {
  const c = AGE_CURVE[platform];
  if (!(ageDays > 0)) return c[0][1];
  for (let i = 1; i < c.length; i++) {
    const [x0, y0] = c[i - 1];
    const [x1, y1] = c[i];
    if (ageDays <= x1) return y0 + ((y1 - y0) * (ageDays - x0)) / (x1 - x0);
  }
  return 1;
}

export function median(v: readonly number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

type P = Pick<LearnPost, "bufferId" | "platform" | "type" | "sentAt" | "metrics" | "metricsUpdatedAt">;

/** Age when the metrics were read, in days. */
const ageAt = (p: P) => (Date.parse(p.metricsUpdatedAt ?? "") - Date.parse(p.sentAt)) / DAY;
/** An average, so it doesn't grow with age. */
const isAverage = (k: string) => k === "avgWatch";

export type Read = (m: Metrics) => number | undefined;
const final = (p: P, read: Read, average: boolean): number | null => {
  const v = p.metrics ? read(p.metrics) : undefined;
  if (v === undefined) return null;
  return average ? v : v / reached(p.platform, ageAt(p));
};

function peerValues(p: P, all: readonly P[], read: Read, average: boolean): number[] {
  const t = Date.parse(p.sentAt);
  const near = all.filter((x) => x.platform === p.platform && x.type !== "story" && x.bufferId !== p.bufferId && Math.abs(Date.parse(x.sentAt) - t) <= WINDOW);
  const same = near.filter((x) => x.type === p.type);
  let best: number[] = [];
  for (const tier of [same.filter((x) => Date.parse(x.sentAt) < t), same, near]) {
    best = tier.map((x) => final(x, read, average)).filter((v): v is number => v !== null);
    if (best.length >= MIN_PEERS) return best;
  }
  return best.length >= 3 ? best : [];
}

export interface Comparison {
  value: number;
  /** What a typical post had at this age. */
  typical: number;
  ratio: number;
}

/** One number of a post against the platform's median, or null when either is missing. */
export function compare(p: P, all: readonly P[], read: Read, average = false): Comparison | null {
  const mine = final(p, read, average);
  if (mine === null) return null;
  const peers = peerValues(p, all, read, average);
  if (!peers.length) return null;
  const med = median(peers);
  const k = Math.max(1, med * 0.1);
  return { value: read(p.metrics!)!, typical: average ? med : med * reached(p.platform, ageAt(p)), ratio: (mine + k) / (med + k) };
}

export const compareMetric = (p: P, all: readonly P[], name: MetricName) => compare(p, all, (m) => m[name], isAverage(name));

export function scorePost(p: P, all: readonly P[]): number | null {
  if (!p.metrics || p.type === "story") return null;
  const log = (c: Comparison | null) => (c ? Math.max(-CAP, Math.min(CAP, Math.log2(c.ratio))) : null);
  const mean = (v: (number | null)[]) => {
    const n = v.filter((x): x is number => x !== null);
    return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null;
  };
  const parts: [number, number | null][] = [
    [SHARES.engage, log(compare(p, all, (m) => (m.saves === undefined && m.shares === undefined ? undefined : (m.saves ?? 0) + (m.shares ?? 0))))],
    [SHARES.watch, mean([log(compare(p, all, (m) => m.views ?? m.reach)), log(compareMetric(p, all, "avgWatch"))])],
    [SHARES.follows, log(compareMetric(p, all, "follows"))],
    [SHARES.comments, log(compareMetric(p, all, "comments"))],
  ];
  const have = parts.filter((x): x is [number, number] => x[1] !== null);
  if (!have.length) return null;
  const total = have.reduce((n, [w]) => n + w, 0);
  return Math.round(100 * 2 ** (have.reduce((n, [w, v]) => n + w * v, 0) / total));
}

export const scoreAll = <T extends LearnPost>(posts: readonly T[]): T[] => posts.map((p) => ({ ...p, score: scorePost(p, posts) }));
