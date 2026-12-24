/** The Competitors part of the day's brief (pure). Patterns and numbers only, never their text. */
import { compactNumber } from "@/lib/format";
import { HOOK_STYLE_LABEL, isHookStyle } from "@/lib/learning/hooks";
import { times } from "@/lib/learning/insights";
import { themeById } from "@/lib/social/themes";
import type { AccountNotes, ComparisonNotes } from "./analyse";
import type { AccountStats, Comparison, Group, MeasuredPost, OurStats } from "./stats";
import { igSource, type ReadRow } from "./types";

export const MAX_CHARS = 3500;
export const TITLE = "COMPETITORS";
export const NOT_READ = `${TITLE}\nNot read today.`;

const theme = (id: string) => themeById(id)?.label ?? id;
const hook = (k: string) => (isHookStyle(k) ? HOOK_STYLE_LABEL[k] : k);
const n = (x: number) => compactNumber(Math.round(x));
const list = (o: Record<string, number>, max: number) => Object.keys(o).slice(0, max).join(", ");
const group = (label: (k: string) => string) => (g: Group) => `${label(g.key)} (${times(g.ratio)} their median, ${g.posts} posts)`;

function topPost(p: MeasuredPost): string {
  const about = [p.theme ? theme(p.theme) : null, p.repos.length ? p.repos.slice(0, 3).join(", ") : null].filter(Boolean).join(", ");
  const numbers = p.views !== null ? `${n(p.views)} views${p.viewsPerFollower !== null ? `, ${times(p.viewsPerFollower)} their followers` : ""}` : `${n((p.likes ?? 0) + (p.comments ?? 0))} likes and comments`;
  return `${p.type}${about ? ` on ${about}` : ""}: ${times(p.ratio!)} their median (${numbers})${p.hook === "other" ? "" : `, ${hook(p.hook)}`}`;
}

const flat = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
/** Whether a line is about one of these themes, by its name. */
const names = (line: string, ids: readonly string[]) => ids.some((id) => flat(line).includes(flat(theme(id))));

/** Counted in code; the model got this wrong. */
const FORMATS = /\b(?:carousel|reel|photo|video|format)s?\b/i;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function account(a: AccountStats, read: ReadRow | undefined, notes: AccountNotes | null): string[] {
  const out = ["", `@${a.account}${a.followers !== null ? ` (${n(a.followers)} followers)` : ""}`];
  if (!read || read.status === "failed" || read.status === "started") out.push(`Instagram couldn't be read today.${a.posts.length ? " From earlier readings:" : ""}`);
  if (!a.posts.length) return out;
  const usual = [
    Object.entries(a.formats).map(([k, v]) => `${v} ${k}${v === 1 ? "" : "s"}`).join(", "),
    a.medianViews !== null ? `median reel ${n(a.medianViews)} views${a.medianViewsPerFollower !== null ? ` (${times(a.medianViewsPerFollower)} their followers)` : ""}` : null,
    a.hours.length ? `posts mostly around ${a.hours.join(", ")} UK` : null,
    a.captionLength !== null ? `captions about ${Math.round(a.captionLength)} characters` : null,
  ].filter(Boolean);
  out.push(`${usual.join("; ")}.`);
  const good = [...a.themes.filter((g) => g.ratio >= 1.1).slice(0, 2).map(group(theme)), ...a.hooks.filter((g) => g.key !== "other" && g.ratio >= 1.1).slice(0, 2).map(group((k) => `hooks: ${hook(k)}`))];
  if (good.length) out.push(`Works for them: ${good.join("; ")}.`);
  a.top.forEach((p, i) => out.push(`${i + 1}. ${cap(topPost(p))}.`));
  if (!a.top.length) out.push("No post clearly beats their median, or there are too few to compare yet.");
  if (notes?.why.length) out.push(`Why, probably: ${notes.why.join(" ")}`);
  const kinds = [list(a.languages, 3), list(a.topics, 5)].filter(Boolean).join("; ");
  if (kinds) out.push(`Repos they show: ${kinds}.`);
  return out;
}

export interface CompetitorBriefInput {
  accounts: { stats: AccountStats; notes: AccountNotes | null }[];
  reads: readonly ReadRow[];
  site: { host: string; read: boolean };
  ours: OurStats;
  comparison: Comparison;
  notes: ComparisonNotes | null;
}

export function competitorBrief(o: CompetitorBriefInput): string {
  const { comparison: c, ours } = o;
  if (!o.accounts.some((a) => a.stats.posts.length) && !c.repos.length && !c.unknown.length) return NOT_READ;
  const lines = [`${TITLE} (public numbers; learn from the pattern, never copy their text)`];
  for (const a of o.accounts) lines.push(...account(a.stats, o.reads.find((r) => r.source === igSource(a.stats.account)), a.notes));

  lines.push("", "WHAT WE CAN DO");
  const us = (["views", "saves", "shares"] as const).flatMap((m) => (ours.reel[m] === undefined ? [] : [`${n(ours.reel[m]!)} ${m}`]));
  if (us.length) lines.push(`Our median Instagram reel: ${us.join(", ")}.`);
  const hooks = o.accounts.flatMap((a) => a.notes?.hooks ?? []).slice(0, 4);
  if (hooks.length) lines.push("Hooks to try:", ...hooks.map((h) => `- ${h}`));
  const topics = [...(c.themes.length ? [`They cover, we haven't in 90 days: ${c.themes.slice(0, 4).map(theme).join(", ")}.`] : []), ...(o.notes?.topics ?? []).filter((t) => !names(t, c.themes))];
  if (topics.length) lines.push("Topics to try:", ...topics.map((t) => `- ${t}`));
  if (c.repos.length) lines.push(`Repos they show and we haven't (check before use): ${c.repos.slice(0, 8).map((r) => r.fullName).join(", ")}.`);
  if (c.unknown.length) lines.push(`Also theirs, but not in our data, so unchecked: ${c.unknown.slice(0, 5).join(", ")}.`);
  // The model may repeat a theme listed already, or call something they do cover a gap.
  const covered = o.accounts.flatMap((a) => Object.keys(a.stats.themeCounts));
  const all = o.accounts.flatMap((a) => a.stats.posts);
  const carousels = all.filter((p) => p.type === "carousel").length;
  const gaps = [...(all.length >= 10 && carousels / all.length < 0.2 ? [`Carousels: only ${carousels} of their last ${all.length} posts.`] : []), ...(c.gaps.length ? [`Works for us, they don't cover it: ${c.gaps.slice(0, 4).map(theme).join(", ")}.`] : []), ...(o.notes?.gaps ?? []).filter((g) => !names(g, covered) && !FORMATS.test(g)).map((g) => `AI idea, check it: ${g}`)];
  if (gaps.length) lines.push("Gaps they leave:", ...gaps.map((g) => `- ${g}`));
  if (!o.site.read) lines.push(`${o.site.host} couldn't be read today.`);

  // Whole lines only, so nothing is cut in the middle.
  let text = "";
  for (const l of lines) {
    if (text.length + l.length + 1 > MAX_CHARS) break;
    text += (text ? "\n" : "") + l;
  }
  return text;
}
