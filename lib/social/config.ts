/**
 * Carousel settings from config/social.json (validated once at import; a broken file fails tests
 * and the job, never a post).
 */
import socialJson from "@/config/social.json";
import type { ContentFilter } from "@/lib/content-filter";

export interface HashtagRule {
  tag: string;
  topics?: string[];
  languages?: string[];
  /** Whole words matched in the name, description and summary (lower-cased). */
  words?: string[];
}

export interface SocialConfig {
  handle: string;
  timezone: string;
  /** UK local "HH:MM" times of the daily themed carousel. */
  daily: string[];
  /** UK weekdays the daily themed carousel runs on (the others have none). */
  dailyDays: ("Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun")[];
  weekly: { weekday: "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun"; time: string };
  repeatDays: number;
  /** Exact repo count per carousel (never fewer: the slot is skipped instead). */
  repos: { daily: number; weekly: number };
  cta: string;
  /** One line directly under the CTA (content guide §2). */
  promo: string;
  /** Buffer channels to post to (ids from the social workflow's dry run). Empty = generate only. */
  channels: { id: string; service: "instagram" | "tiktok"; name?: string }[];
  hashtags: { fixed: string[]; fill: string[]; pool: HashtagRule[] };
  /** Whole words/phrases that keep a repo off the carousels and the whole site. */
  contentFilter: string[];
  /** Phrases cut out before matching contentFilter ("cheat sheet", "anti cheat"). */
  contentFilterExceptions: string[];
  /** Words that show a repo genuinely helps people earn (the only case for a money headline). */
  moneyWords: string[];
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const TAG = /^[a-z0-9]+$/;

export function validateSocialConfig(raw: unknown): { config: SocialConfig | null; errors: string[] } {
  const errors: string[] = [];
  const c = raw as Partial<SocialConfig> | null;
  if (!c || typeof c !== "object") return { config: null, errors: ["not an object"] };
  if (typeof c.handle !== "string" || !/^[a-z0-9._]+$/.test(c.handle)) errors.push("handle must be an Instagram handle without @");
  if (c.timezone !== "Europe/London") errors.push("timezone must be Europe/London");
  if (!Array.isArray(c.daily) || !c.daily.length || !c.daily.every((t) => TIME.test(t))) errors.push("daily must be HH:MM times");
  if (!Array.isArray(c.dailyDays) || !c.dailyDays.length || !c.dailyDays.every((d) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].includes(d)) || new Set(c.dailyDays).size !== c.dailyDays.length) {
    errors.push("dailyDays must be unique weekdays (Mon..Sun)");
  }
  if (!c.weekly || !TIME.test(c.weekly.time ?? "") || !["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].includes(c.weekly.weekday)) {
    errors.push("weekly needs a weekday (Mon..Sun) and an HH:MM time");
  }
  if (!Number.isInteger(c.repeatDays) || c.repeatDays! < 1) errors.push("repeatDays must be a positive integer");
  if (!c.repos || c.repos.daily !== 5 || c.repos.weekly !== 10) errors.push("repos must be { daily: 5, weekly: 10 } (content guide §4)");
  if (typeof c.cta !== "string" || !c.cta.endsWith(".")) errors.push("cta must be a sentence");
  if (typeof c.promo !== "string" || !/[.?]$/.test(c.promo) || c.promo.includes("\n") || /https?:\/\/|www\.|#/i.test(c.promo) || /\p{Extended_Pictographic}/u.test(c.promo)) {
    errors.push("promo must be one sentence (no URL, hashtag, emoji or line break)");
  }
  if (!Array.isArray(c.channels) || !c.channels.every((ch) => ch && typeof ch.id === "string" && ch.id.length > 0 && ["instagram", "tiktok"].includes(ch.service))) {
    errors.push('channels must be [{ "id": "<buffer channel id>", "service": "instagram" | "tiktok" }]');
  } else if (new Set(c.channels.map((ch) => ch.id)).size !== c.channels.length) errors.push("channel ids must be unique");
  const h = c.hashtags;
  if (!h || !Array.isArray(h.fixed) || !Array.isArray(h.fill) || !Array.isArray(h.pool)) errors.push("hashtags needs fixed, fill and pool");
  else {
    const all = [...h.fixed, ...h.fill, ...h.pool.map((p) => p.tag)];
    if (!all.every((t) => typeof t === "string" && TAG.test(t))) errors.push("hashtags must be lowercase letters/digits without #");
    if (new Set(all).size !== all.length) errors.push("hashtags must be unique across fixed, fill and pool");
    if (h.fixed.length + h.fill.length < 5) errors.push("fixed + fill must give at least 5 hashtags");
  }
  if (!Array.isArray(c.contentFilter) || !c.contentFilter.every((w) => typeof w === "string" && w === w.toLowerCase())) {
    errors.push("contentFilter must be lowercase strings");
  }
  if (!Array.isArray(c.contentFilterExceptions) || !c.contentFilterExceptions.every((w) => typeof w === "string" && w.trim() && w === w.toLowerCase())) {
    errors.push("contentFilterExceptions must be lowercase, non-empty strings");
  }
  if (!Array.isArray(c.moneyWords) || !c.moneyWords.length || !c.moneyWords.every((w) => typeof w === "string" && w === w.toLowerCase())) {
    errors.push("moneyWords must be lowercase strings");
  }
  return { config: errors.length ? null : (c as SocialConfig), errors };
}

function load(): SocialConfig {
  const { config, errors } = validateSocialConfig(socialJson);
  if (!config) throw new Error(`config/social.json is invalid:\n${errors.join("\n")}`);
  return config;
}

export const SOCIAL: SocialConfig = load();

/** The content filter for carousels and the site: words + exception phrases. */
export const CONTENT_FILTER: ContentFilter = { words: SOCIAL.contentFilter, exceptions: SOCIAL.contentFilterExceptions };
