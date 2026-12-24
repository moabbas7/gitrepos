/**
 * Daily carousel themes from config/themes.json (pure, tested; brand/content-guide.md §6).
 *  - Rotation: one theme per day in config order, starting after the last daily's theme and never
 *    using that one again, so no theme runs two days in a row. A theme that can't fill the carousel
 *    is passed over for the next.
 *  - A repo fits a theme by GitHub topic, or by a phrase in its own name/description (AI summaries
 *    mention too much in passing), above the theme's size and age minimums, with none of its
 *    excluded words. A theme with `only` picks from that hand-checked list and nothing else.
 *  - "trending" has no rules of its own: it is the Trending Today carousel.
 */
import themesJson from "@/config/themes.json";
import { haystack, hasWord, type FilterText } from "@/lib/content-filter";

export const TRENDING = "trending";

export interface Theme {
  id: string;
  label: string;
  /** What the theme is about (for the copy prompt). */
  about: string;
  topics: string[];
  phrases: string[];
  exclude: string[];
  /** Lower-cased owner/name allowlist; null = any matching repo. */
  only: ReadonlySet<string> | null;
  minStars: number;
  maxStars: number;
  minAgeDays: number;
  hooks: string[];
  /** Headlines may talk about earning money. */
  money: boolean;
  /** Must be on the cover and in the caption. */
  disclaimer: string | null;
}

export const HOOK_WORDS = { min: 3, max: 10 } as const;
export const HOOK_CHARS = 60;

const STAR = /\bstar(s|red|ring)?\b/i;
const MONEY = /\b(money|earn|earning|earnings|income|profit|cash|paid|side hustle|revenue|rich)\b/i;
/** Made-up amounts ("$5,000 a month", "10k"): never, in any theme. */
const AMOUNT = /[$£€]\s?\d|\b\d[\d,.]*\s?(k|m|usd|gbp|eur|dollars?|pounds?|euros?)\b/i;
/** Hacking other people's accounts or devices: never a hook. */
const HACK_VERB = /\b(hack|hacks|hacked|crack|cracks|break into|breaks into|spy|spies|spying|steal|steals|take over|bypass|unlock|get into)\b/i;
const HACK_TARGET =
  /\b(accounts?|instagram|whatsapp|facebook|snapchat|tiktok|gmail|email|emails|phones?|iphones?|android|devices?|wi-?fi|webcams?|cameras?|passwords?|someone|someone's|anyone|anyone's|anybody|people|people's|friends?|neighbou?rs?|partner|girlfriend|boyfriend|ex)\b/i;

export const plain = (h: string) => h.replace(/\[\[|\]\]/g, "").trim();

/** Broken rules in a theme headline or hook (empty = OK). */
export function themeHookErrors(theme: Theme, text: string, repoCount: number): string[] {
  const t = plain(text);
  const errors: string[] = [];
  const words = t.split(/\s+/).filter(Boolean).length;
  if (words < HOOK_WORDS.min || words > HOOK_WORDS.max) errors.push(`must be ${HOOK_WORDS.min}–${HOOK_WORDS.max} words (${words})`);
  if (t.length > HOOK_CHARS) errors.push(`longer than ${HOOK_CHARS} characters`);
  if (STAR.test(t)) errors.push("must not say star/stars/starred/starring");
  if (AMOUNT.test(t)) errors.push("must not name an amount of money");
  for (const n of t.match(/\b\d+\b/g) ?? []) if (Number(n) !== repoCount) errors.push(`says ${n} but the post has ${repoCount} repos`);
  // "paid apps" describes the app, not earnings.
  if (!theme.money && MONEY.test(t.replace(/\bpaid (apps?|software|tools?|plans?|subscriptions?)\b/gi, ""))) errors.push("promises money outside the make-money theme");
  if (HACK_VERB.test(t) && HACK_TARGET.test(t)) errors.push("must not promise hacking accounts, devices or people");
  return errors;
}

type RawTheme = {
  id?: string;
  label?: string;
  about?: string;
  match?: { topics?: string[]; phrases?: string[] };
  exclude?: string[];
  only?: string[];
  minStars?: number;
  maxStars?: number;
  minAgeDays?: number;
  hooks?: string[];
  money?: boolean;
  disclaimer?: string;
};

export function parseThemes(raw: unknown, repoCount = 5): Theme[] {
  const c = raw as { defaults?: { minStars?: number; minAgeDays?: number }; themes?: RawTheme[] };
  const errors: string[] = [];
  const out: Theme[] = [];
  for (const t of c?.themes ?? []) {
    const id = t.id ?? "";
    if (!/^[a-z0-9-]+$/.test(id) || out.some((x) => x.id === id)) errors.push(`theme id "${id}" must be unique, lowercase`);
    if (!t.label) errors.push(`${id}: needs a label`);
    const theme: Theme = {
      id,
      label: t.label ?? "",
      about: t.about ?? t.label ?? "",
      topics: t.match?.topics ?? [],
      phrases: t.match?.phrases ?? [],
      exclude: t.exclude ?? [],
      only: t.only ? new Set(t.only.map((x) => x.toLowerCase())) : null,
      minStars: t.minStars ?? c.defaults?.minStars ?? 0,
      maxStars: t.maxStars ?? Infinity,
      minAgeDays: t.minAgeDays ?? c.defaults?.minAgeDays ?? 0,
      hooks: t.hooks ?? [],
      money: t.money === true,
      disclaimer: t.disclaimer ?? null,
    };
    if (id !== TRENDING) {
      if (theme.hooks.length < 2) errors.push(`${id}: needs at least 2 hooks`);
      for (const h of theme.hooks) {
        const marked = h.match(/\[\[[^\]]+\]\]/g)?.length ?? 0;
        for (const e of [...themeHookErrors(theme, h, repoCount), ...(marked < 1 || marked > 2 ? ["needs 1–2 [[gradient]] parts"] : [])]) errors.push(`${id}: hook "${h}" ${e}`);
      }
    }
    out.push(theme);
  }
  if (out[0]?.id !== TRENDING) errors.push(`the first theme must be "${TRENDING}"`);
  if (out.length < 2) errors.push("needs at least 2 themes");
  if (errors.length) throw new Error(`config/themes.json is invalid:\n${errors.join("\n")}`);
  return out;
}

export const THEMES: Theme[] = parseThemes(themesJson);
export const themeById = (id: unknown): Theme | null => THEMES.find((t) => t.id === id) ?? null;

/** Themes to try for a day, in order: from the one after `lastId`, never `lastId` itself. */
export function themeOrder(lastId: string | null, themes: readonly Theme[] = THEMES): Theme[] {
  const i = themes.findIndex((t) => t.id === lastId);
  return i < 0 ? [...themes] : [...themes.slice(i + 1), ...themes.slice(0, i)];
}

export interface ThemeRepo extends FilterText {
  owner: string;
  name: string;
  stars: number;
  createdAt: string | null;
}

/** Guardrails only (also re-checked before pushing): why a repo may not be in this theme, or null. */
export function themeBlockReason(theme: Theme, r: ThemeRepo): string | null {
  if (theme.only && !theme.only.has(`${r.owner}/${r.name}`.toLowerCase())) return `not on the ${theme.id} list`;
  const hay = haystack(r);
  const hit = theme.exclude.find((w) => hasWord(hay, w));
  return hit ? `${theme.id} guardrail: "${hit}"` : null;
}

/** How well a repo fits: 2 = its name/description says so (or it's on the list), 1 = by topic only, 0 = no. */
export function themeFit(theme: Theme, r: ThemeRepo, now: Date): 0 | 1 | 2 {
  if (r.stars < theme.minStars || r.stars >= theme.maxStars) return 0;
  const age = r.createdAt ? (now.getTime() - Date.parse(r.createdAt)) / 86_400_000 : NaN;
  if (!(age >= theme.minAgeDays)) return 0;
  if (themeBlockReason(theme, r)) return 0;
  if (theme.only) return 2;
  if (!theme.topics.length && !theme.phrases.length) return 2;
  const own = haystack({ name: r.name, description: r.description });
  if (theme.phrases.some((p) => hasWord(own, p))) return 2;
  const topics = (r.topics ?? []).map((t) => t.toLowerCase());
  return theme.topics.some((t) => topics.includes(t)) ? 1 : 0;
}

/** The theme's template hook for a post id: steps through the list each time the theme comes round. */
export const themeHook = (theme: Theme, seed: string): string => theme.hooks[themeRound(seed) % theme.hooks.length];

/** Which round of the rotation a post id falls in (about THEMES.length days each). */
export function themeRound(seed: string): number {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(seed);
  const day = m ? Math.floor(Date.parse(`${m[1]}T00:00:00Z`) / 86_400_000) : 0;
  return Math.floor(day / THEMES.length);
}

export const themeSub = (theme: Theme) =>
  theme.id === "hidden-gems" ? "Smaller open-source projects gaining momentum on GitHub this week." : "Open-source picks gaining momentum on GitHub this week.";
