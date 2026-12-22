/**
 * Keyword content filter (adult, gambling, piracy, cheats, malware lures), shared by the
 * carousels (lib/social/select.ts) and the whole site (lib/site-data/hidden.ts). The word list and
 * the exception phrases live in config/social.json. Pure.
 *
 * Matching is whole-word / whole-phrase over a repo's own text (owner, name, description,
 * summary, topics), lower-cased, with punctuation, hyphens and underscores read as spaces, so
 * "cheatsheet" never hits "cheat". Exception phrases are cut out first, so "Cheat Sheet" and
 * "Anti-Cheat" don't hit "cheat".
 *
 * lurePattern() adds the fixed description templates of mass-produced download lures. Those accounts
 * are usually deleted within weeks, so the text is all there is to go on. Accounts that still exist
 * are scored by the spam guard (jobs/lib/spam.ts).
 */

export interface FilterText {
  owner?: string | null;
  name?: string | null;
  description?: string | null;
  summary?: string | null;
  topics?: readonly string[] | null;
}

export interface ContentFilter {
  words: readonly string[];
  /** Phrases removed before matching (false positives such as "cheat sheet"). */
  exceptions: readonly string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[-_/.:,;()[\]!?"'`]+/g, " ").replace(/\s+/g, " ").trim();

/** Lower-cased searchable text for a repo, padded with spaces for whole-word matching. */
export function haystack(r: FilterText): string {
  return ` ${norm([r.owner ?? "", r.name ?? "", r.description ?? "", r.summary ?? "", ...(r.topics ?? [])].join(" "))} `;
}

/** Whole-word (or whole-phrase) match. */
export const hasWord = (hay: string, w: string) => hay.includes(` ${norm(w)} `);

function withoutExceptions(hay: string, exceptions: readonly string[]): string {
  let out = hay;
  for (const e of exceptions) {
    const p = ` ${norm(e)} `;
    if (p.trim()) while (out.includes(p)) out = out.replace(p, " ");
  }
  return out;
}

/**
 * Lure templates, checked against the live data of 2026-12-22 (nearly every match had already been
 * removed by GitHub). Kept narrow: ordinary "free, open-source app for Windows, Mac and Linux"
 * wording must not match (tests/site-filter.test.ts).
 */
const LURE_TEMPLATES: readonly { label: string; re: RegExp; unless?: RegExp }[] = [
  // "Free open-source Windows PDF editor to merge, split …", "Free offline … planner … on Windows."
  {
    label: "Free … Windows",
    re: /^(?:fast, )?free (?!and\b)(?:[^,.(]*\bwindows\b|.*\b(?:on|for) windows\.?$)/i,
    unless: /\b(?:mac|macos|linux)\b/i,
  },
  // "Treesize Free for Windows 10/11. Scans your drives …"
  { label: "… for Windows 10/11.", re: /\bfor windows 10\/11(?: \(x64\))?[.:,]/i },
  { label: "Windows x64 build", re: /\bnative 64-bit windows 10\/11|\bstandalone windows 10\/11 \(x64\)|\bwindows x64 portable\b|\bportable (?:&|and) windows setup\b/i },
  { label: "alternative access", re: /\balternative access\b|\ball features included\b/i },
];

/** Keyword stuffing: "Keyshot Pro 2025, Keyshot Pro 2025 Windows, Keyshot Pro 2025, …". */
function isStuffed(d: string): boolean {
  const parts = d.toLowerCase().split(", ");
  return parts.length >= 3 && / (?:windows|download|portable)\b/.test(parts.join(", ")) && parts.filter((p) => p === parts[0]).length >= 2;
}

/** The download-lure template the repo's description follows, or null. */
export function lurePattern(r: FilterText): string | null {
  const d = (r.description ?? "").trim();
  if (!d) return null;
  const t = LURE_TEMPLATES.find((x) => x.re.test(d) && !x.unless?.test(d));
  if (t) return `lure template: ${t.label}`;
  return isStuffed(d) ? "lure template: repeated keywords" : null;
}

/**
 * The first content-filter term the repo matches, else the lure template it follows, or null.
 * `filter` is either a plain word list (no exceptions) or words + exceptions.
 */
export function contentFilterHit(r: FilterText, filter: readonly string[] | ContentFilter): string | null {
  const { words, exceptions } = Array.isArray(filter) ? { words: filter as readonly string[], exceptions: [] } : (filter as ContentFilter);
  const hay = withoutExceptions(haystack(r), exceptions);
  return words.find((w) => hasWord(hay, w)) ?? lurePattern(r);
}

/** A topic slug (e.g. "cheat", "mod-menu") that matches the filter on its own. */
export function topicFilterHit(topic: string, filter: ContentFilter): string | null {
  return contentFilterHit({ topics: [topic] }, filter);
}
