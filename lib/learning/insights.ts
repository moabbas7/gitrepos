/** Plain one-line facts per reel, from its numbers and the platform's medians (pure, no AI). */
import { compactNumber } from "@/lib/format";
import { compareMetric, type Comparison } from "./score";
import { PLATFORM_LABEL, PLATFORMS, type LearnPost, type MetricName, type Platform } from "./types";

export const INSIGHT_HEADER = ["folder", "date_uk", "worked", "didnt_work", "numbers", "updated_at_utc"] as const;
export interface InsightRow {
  folder: string;
  date_uk: string;
  worked: string;
  didnt_work: string;
  numbers: string;
  updated_at_utc: string;
}

const SHORT: Record<Platform, string> = { instagram: "IG", tiktok: "TikTok", youtube: "YT" };
const COMPARED: readonly MetricName[] = ["saves", "shares", "avgWatch", "views", "comments", "likes"];
const NAME: Record<string, string> = { saves: "saves", shares: "shares", avgWatch: "average watch time", views: "views", comments: "comments", likes: "likes" };
const NUMBERS: readonly [MetricName, (v: number) => string][] = [
  ["views", (v) => `${compactNumber(v)} views`],
  ["saves", (v) => `${compactNumber(v)} saves`],
  ["shares", (v) => `${compactNumber(v)} shares`],
  ["comments", (v) => `${compactNumber(v)} comments`],
  ["likes", (v) => `${compactNumber(v)} likes`],
  ["avgWatch", (v) => `avg watch ${Math.round(v)}s`],
];

export const times = (r: number) => `${r >= 10 ? Math.round(r) : (Math.round(r * 10) / 10).toFixed(1)}x`;
const amount = (m: MetricName, v: number) => (m === "avgWatch" ? `${Math.round(v)}s` : compactNumber(Math.round(v)));

export interface Fact extends Comparison {
  platform: Platform;
  metric: MetricName;
}

/** Every comparable number of a post on its platforms. Counts under 5 on both sides say nothing. */
export function facts(copies: readonly LearnPost[], all: readonly LearnPost[]): Fact[] {
  return copies.flatMap((p) =>
    COMPARED.flatMap((metric) => {
      const c = compareMetric(p, all, metric);
      if (!c || (metric !== "avgWatch" && Math.max(c.value, c.typical) < 5)) return [];
      return [{ ...c, platform: p.platform, metric }];
    }),
  );
}

export const factText = (f: Fact) => `${NAME[f.metric]} on ${PLATFORM_LABEL[f.platform]} (${amount(f.metric, f.value)}, typical ${amount(f.metric, f.typical)})`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const bestFact = (fs: readonly Fact[]) => [...fs].sort((a, b) => b.ratio - a.ratio).find((f) => f.ratio >= 1.2) ?? null;
export const worstFact = (fs: readonly Fact[]) => [...fs].sort((a, b) => a.ratio - b.ratio).find((f) => f.ratio <= 0.8) ?? null;

export function numbersText(copies: readonly LearnPost[], all: readonly LearnPost[]): string {
  return PLATFORMS.flatMap((platform) => {
    const p = copies.find((c) => c.platform === platform);
    if (!p) return [];
    if (!p.metrics) return [`${SHORT[platform]} no numbers yet`];
    const shown = NUMBERS.flatMap(([m, f]) => (p.metrics![m] === undefined ? [] : [f(p.metrics![m]!)]));
    const vs = (["views", "saves", "avgWatch"] as const).flatMap((m) => {
      const c = compareMetric(p, all, m);
      return c ? [`${m === "avgWatch" ? "watch" : m} ${times(c.ratio)}`] : [];
    });
    return [`${SHORT[platform]} ${shown.join(" · ")}${vs.length ? ` (vs our median: ${vs.join(", ")})` : " (no median yet)"}`];
  }).join(" | ");
}

export function insight(copies: readonly LearnPost[], all: readonly LearnPost[], now: Date): InsightRow {
  const f = copies[0].features;
  const row = { folder: f.folder ?? copies[0].postId, date_uk: f.dateUk ?? copies[0].sentAt.slice(0, 10), numbers: numbersText(copies, all), updated_at_utc: `${now.toISOString().slice(0, 19)}Z` };
  if (!copies.some((c) => c.metrics)) return { ...row, worked: "No numbers yet.", didnt_work: "No numbers yet." };
  const fs = facts(copies, all);
  if (!fs.length) return { ...row, worked: "Too few numbers to compare yet.", didnt_work: "Too few numbers to compare yet." };
  const early = now.getTime() - Date.parse(copies[0].sentAt) < 2 * 86_400_000 ? "Early numbers: " : "";
  const line = (x: Fact | null, none: string) => (x ? `${early}${early ? factText(x) : cap(factText(x))}, ${times(x.ratio)} our median.` : none);
  return { ...row, worked: line(bestFact(fs), "Nothing clearly above typical."), didnt_work: line(worstFact(fs), "Nothing clearly below typical.") };
}

/** One row per live reel of the last 7 days, oldest first. */
export function insightRows(posts: readonly LearnPost[], now: Date): InsightRow[] {
  const from = now.getTime() - 7 * 86_400_000;
  const by = new Map<string, LearnPost[]>();
  for (const p of posts) if (p.type === "reel" && Date.parse(p.sentAt) >= from) by.set(p.postId, [...(by.get(p.postId) ?? []), p]);
  return [...by.values()].map((c) => insight(c, posts, now)).sort((a, b) => a.date_uk.localeCompare(b.date_uk) || a.folder.localeCompare(b.folder));
}
