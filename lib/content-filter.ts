/**
 * Keyword content filter (adult, gambling, piracy, cheats, malware lures), shared by the
 * carousels (lib/social/select.ts) and the whole site (lib/site-data/hidden.ts). The word list and
 * the exception phrases live in config/social.json. Pure.
 *
 * Matching is whole-word / whole-phrase over a repo's own text (owner, name, description,
 * summary, topics), lower-cased, with punctuation, hyphens and underscores read as spaces, so
 * "cheatsheet" never hits "cheat". Exception phrases are cut out first, so "Cheat Sheet" and
 * "Anti-Cheat" don't hit "cheat".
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
 * The first content-filter term the repo matches, or null. `filter` is either a plain word list
 * (no exceptions) or words + exceptions.
 */
export function contentFilterHit(r: FilterText, filter: readonly string[] | ContentFilter): string | null {
  const { words, exceptions } = Array.isArray(filter) ? { words: filter as readonly string[], exceptions: [] } : (filter as ContentFilter);
  const hay = withoutExceptions(haystack(r), exceptions);
  return words.find((w) => hasWord(hay, w)) ?? null;
}

/** A topic slug (e.g. "cheat", "mod-menu") that matches the filter on its own. */
export function topicFilterHit(topic: string, filter: ContentFilter): string | null {
  return contentFilterHit({ topics: [topic] }, filter);
}
