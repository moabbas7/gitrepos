/**
 * What the week's video is about (pure). Four families take turns: free alternatives to paid apps,
 * "best open-source X", this week's trending repos, and the carousel themes. The family used longest
 * ago goes first and last week's is never used again; inside a family the variants take turns the
 * same way. A variant without enough good repos is passed over.
 */
import { THEMES, TRENDING, type Theme } from "@/lib/social/themes";
import { TOOLS } from "./prices";
import type { PastVideo } from "./store";

export type Family = "alternatives" | "best" | "trending" | "theme";
export const FAMILIES: readonly Family[] = ["alternatives", "best", "trending", "theme"];

export interface Variant {
  family: Family;
  id: string;
  /** What the video is about, for titles: "AI agents". */
  subject: string;
  /** Repo rules; null for this week's trending repos. */
  theme: Theme | null;
}

const best = (id: string, subject: string, topics: string[], phrases: string[]): Variant => ({
  family: "best",
  id: `best-${id}`,
  subject,
  theme: { id: `best-${id}`, label: subject, about: subject, topics, phrases, exclude: ["crypto", "trading", "jailbreak", "uncensored", "account pool", "anti detect", "captcha", "free api key"], only: null, minStars: 2000, maxStars: Infinity, minAgeDays: 90, hooks: [], money: false, disclaimer: null },
});

/** Paid apps without a price in our list that repos often name. */
const OTHER_APPS = ["Airtable", "DocuSign", "Typeform", "Qualtrics", "Salesforce", "HubSpot", "Intercom", "Zendesk", "Datadog", "Google Analytics", "Google Photos", "Dropbox", "Auth0", "Firebase", "Heroku", "Photoshop", "Confluence", "Obsidian", "Tailscale"];
/** "make alternative" and the like are ordinary English. */
const ORDINARY = new Set(["Make", "Buffer"]);

/** The carousel's theme only knows a few apps by name; the video also takes "<any known app> alternative". */
function alternatives(): Theme | null {
  const base = THEMES.find((t) => t.id === "free-alternatives");
  if (!base) return null;
  const apps = [...TOOLS.map((t) => t.name).filter((n) => !ORDINARY.has(n)), ...OTHER_APPS].map((n) => n.toLowerCase());
  return {
    ...base,
    topics: [...new Set([...base.topics, ...apps.map((n) => `${n.replace(/ /g, "-")}-alternative`)])],
    phrases: [...new Set([...base.phrases, ...apps.map((n) => `${n} alternative`)])],
  };
}

/** Themes that already are one of the other families. */
const COVERED = [TRENDING, "free-alternatives", "agents-devtools"];

export const VARIANTS: readonly Variant[] = [
  { family: "alternatives", id: "alternatives", subject: "Free alternatives to paid apps", theme: alternatives() },
  best("agents", "AI Agents", ["ai-agents", "ai-agent", "agent-framework", "agentic-ai", "coding-agent"], ["ai agent", "ai agents", "agent framework", "coding agent"]),
  best("self-hosted", "Self-Hosted Apps", ["self-hosted", "selfhosted", "homelab"], ["self hosted", "self host", "homelab"]),
  best("dev-tools", "Developer Tools", ["developer-tools", "devtools", "cli", "terminal"], ["developer tool", "developer tools", "for developers", "command line"]),
  { family: "trending", id: "trending", subject: "Trending this week", theme: null },
  ...THEMES.filter((t) => !COVERED.includes(t.id)).map((t): Variant => ({ family: "theme", id: `theme-${t.id}`, subject: t.label, theme: t })),
];

export const variantById = (id: string | null) => VARIANTS.find((v) => v.id === id) ?? null;

/** Variants to try, best first. `past` is newest first. */
export function variantOrder(past: readonly PastVideo[], variants: readonly Variant[] = VARIANTS): Variant[] {
  const last = past[0]?.family;
  const ago = (hit: (p: PastVideo) => boolean) => {
    const i = past.findIndex(hit);
    return i < 0 ? Infinity : i;
  };
  // Infinity - Infinity is NaN; compare instead of subtracting.
  const older = (a: number, b: number) => (a === b ? 0 : a > b ? -1 : 1);
  const families = FAMILIES.filter((f) => f !== last).sort((a, b) => older(ago((p) => p.family === a), ago((p) => p.family === b)) || FAMILIES.indexOf(a) - FAMILIES.indexOf(b));
  return families.flatMap((f) => variants.filter((v) => v.family === f).sort((a, b) => older(ago((p) => p.variant === a.id), ago((p) => p.variant === b.id))));
}

/** Repos in any video published within `days` before `at`. */
export function recentRepoIds(past: readonly PastVideo[], at: Date, days: number): Set<number> {
  const from = at.getTime() - days * 86_400_000;
  return new Set(past.filter((p) => p.at.getTime() > from).flatMap((p) => p.repoIds));
}
