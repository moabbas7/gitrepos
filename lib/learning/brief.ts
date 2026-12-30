/** The daily brief for Instinct (pure, no AI): what did well, what to make more of, topics for today. */
import { themeById } from "@/lib/social/themes";
import { HOOK_STYLE_LABEL, isHookStyle } from "./hooks";
import { bestFact, facts, factText, times, worstFact } from "./insights";
import { platformStats, type GroupStat } from "./learn";
import { PLATFORM_LABEL, PLATFORMS, type LearnPost } from "./types";

export const BRIEF_HEADER = ["date_uk", "platform", "brief"] as const;
export interface BriefRow {
  date_uk: string;
  platform: string;
  brief: string;
}

export interface TopicIdea {
  repo: string;
  what: string;
  /** Theme id it fits. */
  theme: string;
  gained7d: number;
}

const DAY = 86_400_000;
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
const topic = (id: string) => themeById(id)?.label ?? id;
const hook = (s: string) => (isHookStyle(s) ? HOOK_STYLE_LABEL[s] : s);
const stat = (g: GroupStat, name: string) => `${name} (${times(g.average / 100)} typical, ${g.samples} posts)`;

export function buildBrief(o: { day: string; now: Date; posts: readonly LearnPost[]; ideas: readonly TopicIdea[]; competitors?: string | null; schedule?: string | null }): BriefRow {
  const { posts, now } = o;
  const week = posts.filter((p) => p.type === "reel" && Date.parse(p.sentAt) >= now.getTime() - 7 * DAY);
  const lines: string[] = [];
  if (o.schedule) lines.push(o.schedule, "");

  const reels = [...new Set(week.map((p) => p.postId))]
    .map((id) => {
      const copies = week.filter((p) => p.postId === id);
      const scored = copies.filter((p) => p.score !== null);
      return { id, copies, score: scored.length ? mean(scored.map((p) => p.score!)) : null };
    })
    .filter((r): r is typeof r & { score: number } => r.score !== null)
    .sort((a, b) => b.score - a.score);
  lines.push("TOP REELS, LAST 7 DAYS (1.0x = our typical post)");
  if (!reels.length) lines.push("No reel has numbers to compare yet.");
  reels.slice(0, 3).forEach((r, i) => {
    const best = bestFact(facts(r.copies, posts));
    const per = r.copies.filter((c) => c.score !== null).map((c) => `${PLATFORM_LABEL[c.platform]} ${times(c.score! / 100)}`);
    lines.push(`${i + 1}. ${r.id}${r.copies[0].features.title ? ` "${r.copies[0].features.title}"` : ""}: ${per.join(", ")}.${best ? ` Why: ${factText(best)}.` : ""}`);
  });

  const covered = PLATFORMS.filter((p) => posts.some((x) => x.platform === p && x.type !== "story"));
  for (const p of covered) {
    const topics = platformStats(posts, p, now, "theme");
    const hooks = platformStats(posts, p, now, "hookStyle");
    const more = [...topics.filter((g) => g.average >= 110).slice(0, 3).map((g) => stat(g, topic(g.key))), ...hooks.filter((g) => g.average >= 110).slice(0, 2).map((g) => stat(g, `hooks: ${hook(g.key)}`))];
    const less = [...topics.filter((g) => g.average <= 90).slice(-3).reverse().map((g) => stat(g, topic(g.key))), ...hooks.filter((g) => g.average <= 90).slice(-2).reverse().map((g) => stat(g, `hooks: ${hook(g.key)}`))];
    lines.push("", PLATFORM_LABEL[p].toUpperCase());
    if (!topics.length && !hooks.length) lines.push("Not enough posts to compare topics yet (3 of a kind needed).");
    else {
      lines.push(`Make more of: ${more.join("; ") || "nothing stands out yet"}.`);
      lines.push(`Avoid: ${less.join("; ") || "nothing is clearly weak yet"}.`);
    }
    const weak = week.filter((x) => x.platform === p && x.score !== null).sort((a, b) => a.score! - b.score!)[0];
    const why = weak && weak.score! < 80 ? worstFact(facts([weak], posts)) : null;
    if (why) lines.push(`Weakest reel this week: ${weak.postId}, ${factText(why)}.`);
  }

  lines.push("", "REEL TOPICS FOR TODAY");
  if (!o.ideas.length) lines.push("No safe topic found in today's trending data.");
  o.ideas.forEach((t, i) => lines.push(`${i + 1}. ${t.repo}: ${t.what}. Topic: ${topic(t.theme)}. +${t.gained7d.toLocaleString("en-GB")} stars this week. https://github.com/${t.repo}`));
  if (o.competitors) lines.push("", o.competitors);
  return { date_uk: o.day, platform: covered.map((p) => PLATFORM_LABEL[p]).join(", ") || "none yet", brief: lines.join("\n") };
}

/** Themes to look for reel topics in: best reel topics first, then best carousel themes, then the rest. */
export function ideaThemes(posts: readonly LearnPost[], now: Date, themes: readonly string[]): string[] {
  const avg = (type: "reel" | "carousel") => {
    const by = new Map<string, number[]>();
    for (const p of PLATFORMS) for (const g of platformStats(posts, p, now, "theme", type)) by.set(g.key, [...(by.get(g.key) ?? []), g.average]);
    return [...by].map(([key, v]) => ({ key, a: mean(v) })).sort((a, b) => b.a - a.a);
  };
  const ranked = [...avg("reel"), ...avg("carousel")];
  const good = ranked.filter((x) => x.a >= 100).map((x) => x.key);
  const weak = ranked.filter((x) => x.a <= 90).map((x) => x.key);
  const rest = themes.filter((t) => !good.includes(t) && !weak.includes(t));
  return [...new Set([...good, ...rest, ...themes.filter((t) => weak.includes(t))])].filter((t) => themes.includes(t));
}
