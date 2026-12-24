/**
 * Carousel copy: cover headline, caption hook, and per repo a slide line, 2–3 points and a
 * caption paragraph. One Gemini call per post (free tier) with a hard timeout; anything that
 * fails the guide's rules falls back to a deterministic template. Never throws, never blocks.
 */
import { compactNumber } from "@/lib/format";
import { ogSafe, ogSafeText } from "@/lib/og/text";
import { geminiText, type GeminiOptions } from "@/jobs/lib/summary";
import { LINE_MAX, MONEY_CLAIM, PARAGRAPH_MAX, POINT_MAX, WEEKLY_HEADLINE, hasEmoji, matchesAnyWord, paragraphMax, validateSlideCopy } from "./caption";
import { HOOK_STYLE_HINT, styledHook, type HookStyle } from "@/lib/learning/hooks";
import { HOOK_WORDS, themeHook, themeRound, type Theme } from "./themes";
import type { PostCopy, PostKind, RepoCopy, SocialRepo } from "./types";

export const GEMINI_TIMEOUT_MS = 25_000;

/** Cuts at a word boundary and adds "…" when needed. */
export function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/**
 * Shortens to `max` at the best clause boundary (", " ": " " - " " (" …) so it still reads as a
 * phrase; falls back to a word boundary with "…".
 */
export function clipClause(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  if (t.length <= max) return t;
  const head = t.slice(0, max + 1);
  let best = -1;
  for (const m of head.matchAll(/(, | - | – | — |: |; | \()/g)) if (m.index! >= max * 0.45 && m.index! <= max) best = m.index!;
  return best > 0 ? t.slice(0, best).replace(/[\s,;:\-–—(]+$/, "") : clip(t, max);
}

const ABBREV = /\b(e\.g|i\.e|etc|vs|approx|incl|v\d+(\.\d+)*)\.$/i;

/** First sentence (or the whole text), ignoring "e.g." and the like; without its full stop. */
export function firstSentence(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  const re = /[.!?](\s|$)/g;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const cand = t.slice(0, m.index + 1);
    if (cand.length < 20 || ABBREV.test(cand)) continue;
    // Don't end inside parentheses.
    if ((cand.match(/\(/g) ?? []).length > (cand.match(/\)/g) ?? []).length) continue;
    return cand.replace(/[.!?]+$/, "").trim();
  }
  return t.replace(/[.!?]+$/, "");
}

/** Removes "Community: https://…", "Join our Discord" tails and bare URLs from descriptions. */
function tidyDescription(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s*[-–—|·.]?\s*(community|discord|telegram|join us|join our)\b[^.]*:?\s*$/i, "")
    .replace(/^[A-Za-z][\w ]{0,18}\s·\s+/, "") // "Windows · A modern task manager" -> "A modern task manager"
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The text we describe a repo with: its AI summary, else its GitHub description. Template
 * summaries are never used (they only wrap the description in boilerplate). Null when there is
 * nothing readable: under 4 words, mostly unrenderable (e.g. Chinese), or emoji-only.
 */
export function baseText(r: SocialRepo): string | null {
  for (const c of [r.summarySource === "ai" ? r.summary : null, r.description]) {
    if (!c) continue;
    const safe = ogSafeText(c);
    const t = safe ? tidyDescription(safe) : null;
    if (t && t.split(/\s+/).length >= 4 && !hasEmoji(t)) return t;
  }
  return null;
}

/** Usable summary (content guide §5): something real and readable to say about the repo. */
export const hasUsableSummary = (r: SocialRepo) => baseText(r) !== null;

/** "A modern…" -> "a modern…" (not for acronyms like "AI" or names like "GitHub"). */
const lowerFirst = (s: string) => (/^(A|An|The)\s|^[A-Z][a-z]+\s/.test(s) && !/^[A-Z][a-z]*[A-Z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function daysOld(r: SocialRepo, now: Date): number | null {
  if (!r.createdAt) return null;
  const d = Math.floor((now.getTime() - Date.parse(r.createdAt)) / 86_400_000);
  return Number.isFinite(d) && d >= 0 ? d : null;
}

/** A list after a colon that the slide line had to drop ("…Blender: B-rep modeling, CLI, and MCP server"). */
function featureTail(lead: string, line: string): string | null {
  const rest = lead.slice(line.length);
  if (!/^\s*:\s/.test(rest)) return null;
  const t = rest.replace(/^\s*:\s*/, "").trim();
  if (t.split(/\s+/).length < 2) return null;
  return clipClause(t.charAt(0).toUpperCase() + t.slice(1), POINT_MAX);
}

/**
 * Template points: facts the pills and tags don't already show — age, how much of its total
 * came in this window, and what else the description lists. (With Gemini these are real
 * "why it's interesting" reasons.)
 */
export function templateRepoCopy(r: SocialRepo, kind: PostKind, now: Date, paraMax = PARAGRAPH_MAX): RepoCopy {
  const base = baseText(r) ?? `${r.language ?? "An open-source"} project on GitHub`;
  const lead = firstSentence(base);
  const line = clipClause(lead, LINE_MAX);
  const points: string[] = [];
  const feat = featureTail(lead, line);
  if (feat) points.push(feat);
  const age = daysOld(r, now);
  if (age !== null && age < 60) points.push(age <= 1 ? "Brand new: published in the last day" : `Launched ${age} days ago, already ${compactNumber(r.stars)} stars`);
  else if (r.createdAt) {
    const y = Number(r.createdAt.slice(0, 4));
    points.push(y === now.getUTCFullYear() ? `Launched in ${MONTH_NAMES[Number(r.createdAt.slice(5, 7)) - 1]}, trending now` : `Around since ${y} and trending again`);
  }
  const share = r.stars > 0 ? Math.round((r.gained / r.stars) * 100) : 0;
  if (share >= 2) points.push(`${share}% of all its stars came ${kind === "weekly" ? "this week" : "in one day"}`);
  if (points.length < 2) points.push(r.language ? `Written in ${r.language}` : `${compactNumber(r.stars)} stars on GitHub`);

  const sentence = lead.toLowerCase().startsWith(r.name.toLowerCase())
    ? `${r.name}${lead.slice(r.name.length)}.`
    : /^(a|an|the)\s/i.test(lead)
      ? `${r.name} is ${lowerFirst(lead)}.`
      : `${r.name} - ${lead}.`;
  return { line, points: points.slice(0, 3).map((p) => clip(p, POINT_MAX)), paragraph: clip(sentence, paraMax) };
}

// ---------------------------------------------------------------------------
// Cover headline angles (content guide §4): dailies are list-style, the count first, never
// "star(s)"; the Friday recap always uses WEEKLY_HEADLINE. `{n}` is the repo count; [[…]] marks
// the gradient words. The hook is the headline without markers (every angle is 2–7 words, as the
// caption hook needs).
// ---------------------------------------------------------------------------

export const SAFE_ANGLES: Record<PostKind, readonly string[]> = {
  daily: [
    "{n} GitHub repos you [[shouldn't miss]] today",
    "{n} open-source tools [[trending]] today",
    "{n} GitHub repos [[worth a look]] today",
    "{n} open-source projects [[taking off]] today",
  ],
  weekly: [WEEKLY_HEADLINE],
};

/** Only when every repo genuinely helps people earn (checked by moneyAngleAllowed). */
export const MONEY_ANGLE = "{n} repos that can [[make you money]]";

export { WEEKLY_HEADLINE };
export const angleText = (angle: string, n: number) => angle.replace("{n}", String(n));
export const plainHeadline = (h: string) => h.replace(/\[\[|\]\]/g, "");

/**
 * Deterministic rotation by post id, stepping through the list so consecutive posts never repeat
 * an angle: dailies by UK day (one daily slot), the recap by week.
 */
export function rotateAngle(kind: PostKind, seed: string): string {
  const list = SAFE_ANGLES[kind];
  const m = /^(daily|weekly)-(\d{4}-\d{2}-\d{2})(?:-(\d{4}))?$/.exec(seed);
  let idx: number;
  if (m) {
    const day = Math.floor(Date.parse(`${m[2]}T00:00:00Z`) / 86_400_000);
    idx = kind === "weekly" ? Math.floor(day / 7) : day;
  } else {
    idx = 0;
    for (const ch of seed) idx = (idx * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return list[idx % list.length];
}

/** The money angle is honest only if EVERY repo's own text shows it helps people earn. */
export function moneyAngleAllowed(repos: readonly SocialRepo[], moneyWords: readonly string[]): boolean {
  return repos.length > 0 && repos.every((r) => matchesAnyWord(r, moneyWords));
}

/** Template copy: a safe angle (never the money one) or the theme's own hook, chosen by `seed` (the post id). `hookStyle`: use the theme's hooks of that style if it has any. */
export function templateCopy(repos: readonly SocialRepo[], kind: PostKind, seed: string, now: Date, reason?: string, theme?: Theme | null, hookStyle?: HookStyle | null): PostCopy {
  const headline = theme ? (styledHook(theme.hooks, hookStyle, themeRound(seed)) ?? themeHook(theme, seed)) : angleText(rotateAngle(kind, seed), repos.length);
  const paraMax = paragraphMax(repos.length);
  return {
    hook: plainHeadline(headline),
    headline,
    repos: repos.map((r) => templateRepoCopy(r, kind, now, paraMax)),
    source: "template",
    fallbackReason: reason,
  };
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------

function themeRules(theme: Theme, n: number, hookStyle?: HookStyle | null): string[] {
  const hint = hookStyle ? HOOK_STYLE_HINT[hookStyle] : null;
  return [
    `Theme of this post: ${theme.about}.`,
    `headline: a list-style cover headline of ${HOOK_WORDS.min}-${HOOK_WORDS.max} words (max 60 characters) about that theme, sentence case, no full stop, no colon. If it has a number, it must be ${n}.`,
    `Styles that work: ${theme.hooks.map((h) => `"${h}"`).join(", ")}. Write a fresh one that honestly fits these repos: don't call them plugins, apps, games or courses unless they are.`,
    ...(hint ? [hint] : []),
    "Never use the words star, stars, starred or starring in the headline or hook. Never name an amount of money.",
    theme.money ? "Earning money is this theme's subject and may be mentioned. No crypto, trading, gambling or MLM." : "Do not promise money, earnings or income.",
    ...(theme.disclaimer ? ["This is about legal security testing and learning only. Never suggest hacking other people's accounts, phones, devices or networks."] : []),
    "Wrap 1 or 2 key words of the headline in [[double brackets]] (shown in gradient).",
    `hook: ${HOOK_WORDS.min}-${HOOK_WORDS.max} words for the caption opening (max 60 characters), same rules as the headline, no colon (one is added), no brackets.`,
  ];
}

function systemFor(kind: PostKind, n: number, moneyOk: boolean, theme?: Theme | null, hookStyle?: HookStyle | null): string {
  const angles = [...SAFE_ANGLES[kind], ...(moneyOk ? [MONEY_ANGLE] : [])].map((a) => `"${angleText(a, n)}"`).join(", ");
  const fixed = plainHeadline(WEEKLY_HEADLINE);
  const headlineRules = theme
    ? themeRules(theme, n, hookStyle)
    : kind === "weekly"
      ? [`headline and hook are fixed for this post: set headline to "${WEEKLY_HEADLINE}" and hook to "${fixed}".`]
      : [
          `headline: a list-style cover headline of 3-8 words that STARTS WITH THE NUMBER ${n}, sentence case, no full stop.`,
          `Pick the angle that honestly fits these repos, like: ${angles}. You may rephrase, but keep the number first.`,
          "Never use the words star, stars, starred or starring in the headline.",
          moneyOk
            ? "A money angle is allowed only because every repo here genuinely helps people earn; use it only if that is the strongest honest angle."
            : "Do not promise money, earnings or income: these repos are not all about earning.",
          "Wrap 1 or 2 key words of the headline in [[double brackets]] (shown in gradient).",
          "hook: 2-7 words for the caption opening, no colon (one is added), e.g. \"The diagram nobody drew\".",
        ];
  return [
    theme ? "You write copy for an Instagram carousel about open-source GitHub repositories." : "You write copy for an Instagram carousel about trending GitHub repositories.",
    "Voice: plain English, concrete features, no jargon unless it is the feature itself, no hype words, no emojis, no hashtags, no URLs, no markdown.",
    "Never invent facts: only use the description, summary, topics and numbers given.",
    "Reply with JSON only, exactly this shape:",
    '{"hook": string, "headline": string, "repos": [{"line": string, "points": [string, string, string], "paragraph": string}]}',
    ...headlineRules,
    `repos: same order as given. line: one sentence, max ${LINE_MAX} chars, what it is. points: 2 or 3 short reasons it is interesting, max ${POINT_MAX} chars each, start with a verb or a number, do not repeat the star counts.`,
    `paragraph: 1-2 sentences, max ${paragraphMax(n)} chars, MUST start with the repo name exactly as given, then what it does with concrete features.`,
  ].join("\n");
}

function promptFor(repos: readonly SocialRepo[], kind: PostKind, now: Date, theme?: Theme | null): string {
  const items = repos.map((r) => ({
    name: r.name,
    owner: r.owner,
    description: r.description,
    summary: baseText(r),
    language: r.language,
    topics: r.topics.slice(0, 8),
    stars: r.stars,
    gained: r.gained,
    daysOld: daysOld(r, now),
  }));
  const what = theme ? theme.about : kind === "weekly" ? "the week's top repos by stars gained since Saturday" : "repos gaining the most GitHub stars in the last 24 hours";
  return `Carousel about ${what}.\nRepos:\n${JSON.stringify(items, null, 1)}`;
}

/** Parses and tidies the model's JSON; null if it isn't the expected shape. */
export function parseGeminiCopy(text: string, repos: readonly SocialRepo[]): Omit<PostCopy, "source"> | null {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  let j: { hook?: unknown; headline?: unknown; repos?: unknown };
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (typeof j.hook !== "string" || typeof j.headline !== "string" || !Array.isArray(j.repos) || j.repos.length !== repos.length) return null;
  // One line each: the model sometimes puts line breaks inside a sentence.
  const tidy = (s: unknown) => (typeof s === "string" ? ogSafe(s.replace(/[*_#`]/g, "").replace(/\s+/g, " ").trim()) : "");
  const out: RepoCopy[] = [];
  for (const raw of j.repos as { line?: unknown; points?: unknown; paragraph?: unknown }[]) {
    if (!raw || !Array.isArray(raw.points)) return null;
    out.push({ line: tidy(raw.line), points: raw.points.slice(0, 3).map(tidy).filter(Boolean), paragraph: tidy(raw.paragraph) });
  }
  return { hook: tidy(j.hook).replace(/:$/, ""), headline: typeof j.headline === "string" ? j.headline.replace(/\s+/g, " ").trim() : "", repos: out };
}

/** fetch with a hard timeout, so a hung Gemini call can never block a post. */
export function fetchWithTimeout(ms: number, base: typeof fetch = fetch): typeof fetch {
  return (input, init) => base(input, { ...init, signal: AbortSignal.timeout(ms) });
}

export async function generateCopy(
  repos: readonly SocialRepo[],
  kind: PostKind,
  opts: { seed: string; now: Date; moneyWords: readonly string[]; gemini?: GeminiOptions; theme?: Theme | null; hookStyle?: HookStyle | null },
): Promise<PostCopy> {
  const { theme } = opts;
  const fallback = (reason: string) => templateCopy(repos, kind, opts.seed, opts.now, reason, theme, opts.hookStyle);
  const moneyOk = moneyAngleAllowed(repos, opts.moneyWords);
  try {
    const res = await geminiText(systemFor(kind, repos.length, moneyOk, theme, opts.hookStyle), promptFor(repos, kind, opts.now, theme), {
      ...opts.gemini,
      fetchImpl: fetchWithTimeout(GEMINI_TIMEOUT_MS, opts.gemini?.fetchImpl),
    });
    if (!res.text) return fallback(res.reason ?? "gemini returned nothing");
    const parsed = parseGeminiCopy(res.text, repos);
    if (!parsed) return fallback("gemini JSON had the wrong shape");
    const copy: PostCopy = { ...parsed, source: "ai" };
    // The recap's headline and hook are fixed; whatever the model returned for them is ignored.
    if (kind === "weekly") Object.assign(copy, { headline: WEEKLY_HEADLINE, hook: plainHeadline(WEEKLY_HEADLINE) });
    const errors = validateSlideCopy(copy, repos.length, { moneyOk, kind, theme });
    const max = paragraphMax(repos.length);
    copy.repos.forEach((rc, i) => {
      if (!rc.paragraph.toLowerCase().startsWith(repos[i].name.toLowerCase())) errors.push(`paragraph ${i + 1} doesn't start with the repo name`);
      if (rc.paragraph.length > max) errors.push(`paragraph ${i + 1} too long`);
    });
    const hookWords = copy.hook.split(/\s+/).length;
    if (!theme && (hookWords < 2 || hookWords > 7)) errors.push("hook must be 2–7 words");
    if (theme && copy.hook.includes(":")) errors.push("hook contains a colon");
    if (!theme && MONEY_CLAIM.test(copy.hook) && !moneyOk) errors.push("hook promises money");
    return errors.length ? fallback(`gemini copy broke the guide: ${errors.slice(0, 3).join("; ")}`) : copy;
  } catch (e) {
    return fallback(`gemini error: ${(e as Error).message}`);
  }
}
