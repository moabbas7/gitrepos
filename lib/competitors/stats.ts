/**
 * What the competitors' posts have in common (pure, no AI). A reel is measured by its views, other
 * posts by likes + comments, always against the same account's median of the last 90 days. Posts
 * under a day old are still growing and left out (busy accounts push a post out of the latest 12 in
 * about 2 days, so it can't be longer); under 5 posts of a kind nothing is compared.
 */
import { contentFilterHit, type ContentFilter } from "@/lib/content-filter";
import { captionTopic } from "@/lib/learning/features";
import { hookStyle, type HookStyle } from "@/lib/learning/hooks";
import { median } from "@/lib/learning/score";
import type { LearnPost, MetricName } from "@/lib/learning/types";
import { ukParts } from "@/lib/social/schedule";
import type { CompetitorPost, CompetitorPostType } from "./types";

const DAY = 86_400_000;
export const MIN_PEERS = 5;
export const MIN_GROUP = 3;
export const MIN_AGE_MS = DAY;

/** A repo of our own data. `safe`: visible on the site and past the content filter. */
export interface KnownRepo {
  fullName: string;
  language: string | null;
  topics: string[];
  safe: boolean;
}

export interface MeasuredPost extends CompetitorPost {
  hook: HookStyle;
  theme: string | null;
  repos: string[];
  /** 1 = this account's median for the kind; null = can't be compared. */
  ratio: number | null;
  viewsPerFollower: number | null;
}

export interface Group {
  key: string;
  posts: number;
  ratio: number;
}

export interface AccountStats {
  account: string;
  followers: number | null;
  posts: MeasuredPost[];
  formats: Partial<Record<CompetitorPostType, number>>;
  medianViews: number | null;
  medianViewsPerFollower: number | null;
  captionLength: number | null;
  /** UK hours it posts at most, e.g. "17:00". */
  hours: string[];
  /** Best first; groups with enough posts only. */
  hooks: Group[];
  themes: Group[];
  themeCounts: Record<string, number>;
  languages: Record<string, number>;
  topics: Record<string, number>;
  top: MeasuredPost[];
}

const GITHUB = /github\.com\/([\w.-]+)\/([\w.-]+)/gi;
/** Lower-cased owner/name of every GitHub link in a caption. */
export const linkedRepos = (caption: string) => [...new Set([...caption.matchAll(GITHUB)].map((m) => `${m[1]}/${m[2].replace(/\.git$|\.+$/i, "")}`.toLowerCase()))];

/** Words that look like a project's name ("LearnHarness", "yt-dlp"), lower-cased. */
export const projectNames = (caption: string) =>
  [...new Set((caption.replace(/https?:\/\/\S+|#\w+|@[\w.]+/g, " ").match(/[A-Za-z][\w.-]*\w/g) ?? []).filter((w) => w.length >= 5 && (/[a-z][A-Z]|[A-Z].*[A-Z]/.test(w) || /\w[-_]\w/.test(w))).map((w) => w.toLowerCase()))];

const firstLine = (caption: string) => (caption.split("\n").find((l) => l.trim()) ?? "").trim();
const mid = (v: readonly number[]) => (v.length ? median(v) : null);
const tally = (keys: readonly string[]) => {
  const n: Record<string, number> = {};
  for (const k of keys) n[k] = (n[k] ?? 0) + 1;
  return Object.fromEntries(Object.entries(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
};

export const strength = (p: CompetitorPost): number | null => (p.type === "reel" ? p.views : p.likes === null && p.comments === null ? null : (p.likes ?? 0) + (p.comments ?? 0));

function groups(posts: readonly MeasuredPost[], key: (p: MeasuredPost) => string | null): Group[] {
  const by = new Map<string, number[]>();
  for (const p of posts) {
    const k = key(p);
    if (k && p.ratio !== null) by.set(k, [...(by.get(k) ?? []), p.ratio]);
  }
  return [...by]
    .filter(([, v]) => v.length >= MIN_GROUP)
    .map(([k, v]) => ({ key: k, posts: v.length, ratio: median(v) }))
    .sort((a, b) => b.ratio - a.ratio || b.posts - a.posts);
}

/** `known`: repos of our data by lower-cased full name; `byName`: project name -> full name. */
export function accountStats(o: { account: string; followers: number | null; posts: readonly CompetitorPost[]; known: ReadonlyMap<string, KnownRepo>; byName: ReadonlyMap<string, string>; now: Date }): AccountStats {
  const mine = o.posts.filter((p) => p.account === o.account);
  const settled = (p: CompetitorPost) => Date.parse(`${p.day}T02:00:00Z`) - Date.parse(p.postedAt) >= MIN_AGE_MS;
  const medians = new Map(
    (["reel", "carousel", "photo"] as const).map((t) => {
      const v = mine.filter((p) => p.type === t && settled(p)).flatMap((p) => strength(p) ?? []);
      return [t, v.length >= MIN_PEERS ? median(v) : null];
    }),
  );
  const posts = mine.map((p): MeasuredPost => {
    const names = projectNames(p.caption).flatMap((n) => o.byName.get(n) ?? []);
    const repos = [...new Set([...linkedRepos(p.caption), ...names])].filter((r) => o.known.get(r)?.safe !== false);
    const med = medians.get(p.type);
    const s = strength(p);
    const first = repos.map((r) => o.known.get(r)).find((r) => r);
    return {
      ...p,
      hook: hookStyle(firstLine(p.caption)),
      theme: captionTopic(p.caption, { fullName: first?.fullName ?? null, topics: first?.topics ?? [] }),
      repos,
      ratio: med && s !== null && settled(p) ? s / med : null,
      viewsPerFollower: p.views !== null && o.followers ? p.views / o.followers : null,
    };
  });
  const repos = [...new Set(posts.flatMap((p) => p.repos))].flatMap((r) => o.known.get(r) ?? []);
  const hours = tally(posts.map((p) => `${String(ukParts(new Date(p.postedAt)).hour).padStart(2, "0")}:00`));
  return {
    account: o.account,
    followers: o.followers,
    posts,
    formats: tally(posts.map((p) => p.type)),
    medianViews: medians.get("reel") ?? null,
    medianViewsPerFollower: medians.get("reel") && o.followers ? medians.get("reel")! / o.followers : null,
    captionLength: mid(posts.map((p) => p.caption.length)),
    hours: Object.entries(hours).filter(([, n]) => n > 1).slice(0, 3).map(([h]) => h),
    hooks: groups(posts, (p) => p.hook),
    themes: groups(posts, (p) => p.theme),
    themeCounts: tally(posts.flatMap((p) => p.theme ?? [])),
    languages: tally(repos.flatMap((r) => r.language ?? [])),
    topics: tally(repos.flatMap((r) => r.topics)),
    top: posts.filter((p) => p.ratio !== null && p.ratio >= 1.2).sort((a, b) => b.ratio! - a.ratio!).slice(0, 3),
  };
}

export interface OurStats {
  /** Medians of our Instagram posts. */
  reel: Partial<Record<MetricName, number>>;
  carousel: Partial<Record<MetricName, number>>;
  repos: Set<string>;
  themeCounts: Record<string, number>;
  /** Themes whose posts score at least typical (100). */
  strongThemes: string[];
}

export function ourStats(posts: readonly LearnPost[]): OurStats {
  const medians = (type: LearnPost["type"]) => {
    const mine = posts.filter((p) => p.platform === "instagram" && p.type === type);
    return Object.fromEntries((["views", "saves", "shares"] as const).flatMap((m) => {
      const v = mine.flatMap((p) => p.metrics?.[m] ?? []);
      return v.length >= MIN_GROUP ? [[m, median(v)]] : [];
    }));
  };
  const themed = [...new Map(posts.filter((p) => p.features.theme).map((p) => [p.postId, p])).values()];
  const scores = new Map<string, number[]>();
  for (const p of posts) if (p.features.theme && p.score !== null) scores.set(p.features.theme, [...(scores.get(p.features.theme) ?? []), p.score]);
  return {
    reel: medians("reel"),
    carousel: medians("carousel"),
    repos: new Set(posts.flatMap((p) => p.features.repos.map((r) => r.toLowerCase()))),
    themeCounts: tally(themed.map((p) => p.features.theme!)),
    strongThemes: [...scores].filter(([, v]) => v.length >= MIN_GROUP && median(v) >= 100).map(([k]) => k),
  };
}

export interface Comparison {
  /** Repos they show and we haven't in 90 days, safe ones only. */
  repos: KnownRepo[];
  /** Repos they show that our data doesn't have, so nothing has checked them. */
  unknown: string[];
  /** Theme ids they cover and we haven't. */
  themes: string[];
  /** Theme ids that work for us and they don't touch. */
  gaps: string[];
}

export function compareWithOurs(accounts: readonly AccountStats[], site: readonly string[], ours: OurStats, known: ReadonlyMap<string, KnownRepo>, filter: ContentFilter): Comparison {
  // Their best posts' repos first, then their trending page.
  const shown = accounts.flatMap((a) => a.posts).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0)).flatMap((p) => p.repos);
  const theirs = new Set(accounts.flatMap((a) => Object.keys(a.themeCounts)));
  const lacking = [...new Set([...shown, ...site])].filter((r) => !ours.repos.has(r));
  return {
    repos: lacking.flatMap((r) => known.get(r) ?? []).filter((r) => r.safe),
    unknown: lacking.filter((r) => !known.has(r) && !contentFilterHit({ name: r }, filter)),
    themes: [...theirs].filter((t) => !ours.themeCounts[t]),
    gaps: accounts.some((a) => a.posts.length) ? ours.strongThemes.filter((t) => !theirs.has(t)) : [],
  };
}
