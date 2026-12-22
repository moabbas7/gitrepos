/**
 * Caption, hashtag and content-filter rules from brand/content-guide.md. Pure and tested: the
 * validator is the gate — a caption that breaks a rule is never posted.
 */
import type { SocialConfig } from "./config";
import { haystack, hasWord } from "@/lib/content-filter";
import { HOOK_CHARS, HOOK_WORDS, themeHookErrors, type Theme } from "./themes";
import type { PostCopy, SocialRepo } from "./types";

export { contentFilterHit } from "@/lib/content-filter";

export const CAPTION_MAX = 2200;
export const PARAGRAPH_MAX = 280;
/** Characters kept free for the hook, CTA, promo line, hashtags and blank lines. */
export const CAPTION_RESERVE = 213;

/**
 * Per-repo paragraph budget so the whole caption fits 2,200 characters: 280 for a 5-repo daily,
 * about 196 for the 10-repo recap (hook, CTA, promo line, hashtags and blank lines reserved).
 */
export function paragraphMax(repoCount: number): number {
  return Math.min(PARAGRAPH_MAX, Math.floor((CAPTION_MAX - CAPTION_RESERVE) / repoCount) - 2);
}

/** Never on a cover (content guide §4): "star", "stars", "starred", "starring". */
export const STAR_WORDS = /\bstar(s|red|ring)?\b/i;

/** Whole-word match of any of `words` in a repo's own text (name, description, summary, topics). */
export function matchesAnyWord(r: Pick<SocialRepo, "owner" | "name" | "description" | "summary" | "topics">, words: readonly string[]): boolean {
  const hay = haystack(r);
  return words.some((w) => hasWord(hay, w));
}

/** The headline/hook promises money (only allowed when every repo genuinely helps people earn). */
export const MONEY_CLAIM = /\b(money|earn|earning|income|profit|cash|paid|side hustle|revenue|rich)\b/i;
export const LINE_MAX = 110;
export const POINT_MAX = 60;
export const HASHTAG_COUNT = 5;

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/u;
export const hasEmoji = (s: string) => EMOJI.test(s);

/** 2 fixed + 3 scored from the pool (ties by pool order), topped up from `fill`. Always 5. */
export function pickHashtags(repos: readonly SocialRepo[], cfg: SocialConfig["hashtags"]): string[] {
  const scored = cfg.pool
    .map((rule, i) => {
      let score = 0;
      for (const r of repos) {
        const hay = haystack(r);
        const topics = r.topics.map((t) => t.toLowerCase());
        const hit =
          (rule.languages ?? []).includes(r.language ?? "") ||
          (rule.topics ?? []).some((t) => topics.includes(t)) ||
          (rule.words ?? []).some((w) => hasWord(hay, w));
        if (hit) score++;
      }
      return { tag: rule.tag, score, i };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((s) => s.tag);
  const tags = [...cfg.fixed];
  for (const t of [...scored, ...cfg.fill]) {
    if (tags.length >= HASHTAG_COUNT) break;
    if (!tags.includes(t)) tags.push(t);
  }
  return tags.slice(0, HASHTAG_COUNT).map((t) => `#${t}`);
}

/** Assembles the caption exactly as the guide lays it out (§2); a disclaimer is its own paragraph above the CTA. */
export function buildCaption(copy: Pick<PostCopy, "hook" | "repos">, hashtags: readonly string[], cta: string, promo: string, disclaimer?: string | null): string {
  const hook = copy.hook.trim().replace(/[:.\s]+$/, "");
  const [first, ...rest] = copy.repos.map((r) => r.paragraph.trim());
  const body = [`${hook}: ${first}`, ...rest, ...(disclaimer ? [disclaimer] : [])].join("\n\n");
  return `${body}\n\n${cta}\n${promo}\n\n${hashtags.join(" ")}`;
}

/**
 * Every "must" of the guide. Returns the broken rules (empty = OK). `allowedTags` is the set of
 * tags the config allows (fixed + fill + pool).
 */
export function validateCaption(
  text: string,
  opts: { cta: string; promo: string; allowedTags: ReadonlySet<string>; repoNames: readonly string[]; theme?: Theme | null },
): string[] {
  const errors: string[] = [];
  if (text.length > CAPTION_MAX) errors.push(`longer than ${CAPTION_MAX} characters (${text.length})`);
  if (hasEmoji(text)) errors.push("contains an emoji");
  if (/https?:\/\/|www\./i.test(text)) errors.push("contains a URL");
  const parts = text.split("\n\n");
  const tagLine = parts[parts.length - 1] ?? "";
  const [ctaLine = "", promoLine = "", ...extra] = (parts[parts.length - 2] ?? "").split("\n");
  const tags = tagLine.split(" ");
  if (tags.length !== HASHTAG_COUNT) errors.push(`needs exactly ${HASHTAG_COUNT} hashtags on the last line`);
  for (const t of tags) {
    if (!/^#[a-z0-9]+$/.test(t)) errors.push(`hashtag "${t}" must be lowercase letters/digits`);
    else if (!opts.allowedTags.has(t.slice(1))) errors.push(`hashtag "${t}" is not on the approved list`);
  }
  if (new Set(tags).size !== tags.length) errors.push("duplicate hashtags");
  if (ctaLine !== opts.cta) errors.push(`CTA line must be exactly "${opts.cta}"`);
  if (promoLine !== opts.promo || extra.length) errors.push(`the line under the CTA must be exactly "${opts.promo}"`);
  const paras = parts.slice(0, -2);
  if (opts.theme?.disclaimer && paras.pop() !== opts.theme.disclaimer) errors.push(`needs the disclaimer "${opts.theme.disclaimer}" above the CTA`);
  if (paras.length !== opts.repoNames.length) errors.push(`needs one paragraph per repo (${opts.repoNames.length}), found ${paras.length}`);
  const maxWords = opts.theme ? HOOK_WORDS.max : 7;
  const hook = new RegExp(`^([^:\\n]{2,${HOOK_CHARS}}):\\s`).exec(paras[0] ?? "");
  if (!hook) errors.push("must open with a hook ending in a colon");
  else {
    const words = hook[1].trim().split(/\s+/).length;
    if (words < 2 || words > maxWords) errors.push(`hook must be 2–${maxWords} words (${words})`);
  }
  paras.forEach((p, i) => {
    const own = i === 0 && hook ? p.slice(hook[0].length) : p;
    const max = paragraphMax(opts.repoNames.length);
    if (own.length > max) errors.push(`paragraph ${i + 1} is longer than ${max} characters`);
    const name = opts.repoNames[i];
    if (name && !own.toLowerCase().startsWith(name.toLowerCase())) errors.push(`paragraph ${i + 1} must start with the repo name "${name}"`);
  });
  return errors;
}

export function allowedTags(cfg: SocialConfig["hashtags"]): Set<string> {
  return new Set([...cfg.fixed, ...cfg.fill, ...cfg.pool.map((p) => p.tag)]);
}

/** The Friday recap's fixed cover headline and caption hook (content guide §4). */
export const WEEKLY_HEADLINE = "Trending repos you [[missed]] this week";

/**
 * Slide copy rules (§4): returns broken rules. The daily cover headline is list-style: it starts
 * with the repo count ("5 …"); the Friday recap always uses WEEKLY_HEADLINE. Headlines never say
 * star/stars/starred/starring, and may only promise money when every repo genuinely helps people
 * earn (`moneyOk`, see moneyAngleAllowed). Theme posts follow themeHookErrors instead (§6).
 */
export function validateSlideCopy(copy: PostCopy, repoCount: number, opts: { moneyOk?: boolean; kind?: "daily" | "weekly"; theme?: Theme | null } = {}): string[] {
  const errors: string[] = [];
  const plain = copy.headline.replace(/\[\[|\]\]/g, "").trim();
  const words = plain.split(/\s+/).length;
  if (opts.theme) {
    errors.push(...themeHookErrors(opts.theme, copy.headline, repoCount).map((e) => `headline ${e}`), ...themeHookErrors(opts.theme, copy.hook, repoCount).map((e) => `hook ${e}`));
  } else if (words < 3 || words > 8) errors.push(`headline must be 3–8 words (${words})`);
  if (opts.theme) {
    // Number, star and money rules are in themeHookErrors.
  } else if (opts.kind === "weekly") {
    if (copy.headline !== WEEKLY_HEADLINE) errors.push(`weekly headline must be "${WEEKLY_HEADLINE.replace(/\[\[|\]\]/g, "")}"`);
  } else if (plain.split(/\s+/)[0] !== String(repoCount)) errors.push(`headline must start with the number ${repoCount}`);
  if (STAR_WORDS.test(plain)) errors.push("headline must not say star/stars/starred/starring");
  if (!opts.theme && MONEY_CLAIM.test(plain) && !opts.moneyOk) errors.push("headline promises money but not every repo helps people earn");
  const marked = [...copy.headline.matchAll(/\[\[([^\]]+)\]\]/g)];
  if (marked.length < 1 || marked.length > 2) errors.push("headline needs 1–2 [[gradient]] words");
  if (/[.!]$/.test(plain)) errors.push("headline must not end with a full stop");
  if (copy.repos.length !== repoCount) errors.push(`needs copy for ${repoCount} repos`);
  copy.repos.forEach((r, i) => {
    if (!r.line || r.line.length > LINE_MAX) errors.push(`repo ${i + 1}: line must be 1–${LINE_MAX} characters`);
    if (r.points.length < 2 || r.points.length > 3) errors.push(`repo ${i + 1}: needs 2–3 points`);
    for (const p of r.points) if (!p || p.length > POINT_MAX) errors.push(`repo ${i + 1}: point "${p}" must be 1–${POINT_MAX} characters`);
  });
  for (const s of [copy.headline, copy.hook, ...copy.repos.flatMap((r) => [r.line, r.paragraph, ...r.points])]) {
    if (hasEmoji(s)) {
      errors.push("slide copy contains an emoji");
      break;
    }
  }
  return errors;
}
