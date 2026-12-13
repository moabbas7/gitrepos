/**
 * Hidden repos. The single place that decides what is kept off the site:
 *  - spam-flagged (repos.is_spam, see jobs/lib/spam.ts) or on the manual blocklist
 *    (repo_blocklist, `npm run hide`): VISIBLE_REPO_SQL, also used by the jobs;
 *  - on the site only, also the spam review band (score 4–5): ON_SITE_REPO_SQL;
 *  - on the site only, also anything matching the keyword content filter (config/social.json,
 *    the same one the carousels use): siteFilter(). AdSense doesn't allow adult, gambling,
 *    piracy or malware content anywhere on the site.
 * `npm run allow` overrides the spam guard, the review band and the content filter.
 * Snapshot: filterHidden() drops hidden repos from stored rankings, digests and exports, so a
 * deploy-only rebuild hides a repo without waiting for the next rank run.
 * Pure (no I/O); the queries live in lib/db/public.ts.
 */
import { createHash } from "node:crypto";
import { contentFilterHit, topicFilterHit, type ContentFilter, type FilterText } from "@/lib/content-filter";
import type { Digest, Ranking } from "@/lib/db/public";
import type { DailyExport } from "./types";

const MODERATED = (action: "hide" | "allow") =>
  `EXISTS (SELECT 1 FROM repo_blocklist b WHERE b.action = '${action}' AND (b.full_name = repos.full_name OR b.repo_id = repos.id))`;

/**
 * Condition on a `repos` row: not blocklisted (by id or lower-cased full name), and not spam
 * unless allowed by hand.
 */
export const VISIBLE_REPO_SQL = `(is_spam = 0 OR ${MODERATED("allow")}) AND NOT ${MODERATED("hide")}`;

/** Spam score from which a repo is in the review band (jobs/lib/spam.ts SPAM_REVIEW_SCORE). */
export const SITE_MAX_SPAM_SCORE = 3;

/**
 * Condition for repos the website may show: visible, and not in the spam review band (score 4–5;
 * unscored repos are fine) unless allowed by hand. The jobs keep using VISIBLE_REPO_SQL.
 */
export const ON_SITE_REPO_SQL = `${VISIBLE_REPO_SQL} AND (spam_score IS NULL OR spam_score <= ${SITE_MAX_SPAM_SCORE} OR ${MODERATED("allow")})`;

export interface HiddenSet {
  ids: ReadonlySet<number>;
  /** lower-cased owner/name */
  names: ReadonlySet<string>;
}

export const NO_HIDDEN: HiddenSet = { ids: new Set(), names: new Set() };

export function hiddenSet(rows: readonly { id: number | null; full_name: string | null }[]): HiddenSet {
  const ids = new Set<number>();
  const names = new Set<string>();
  for (const r of rows) {
    if (r.id !== null && r.id !== undefined) ids.add(r.id);
    if (r.full_name) names.add(r.full_name.toLowerCase());
  }
  return { ids, names };
}

export function isHidden(h: HiddenSet, r: { id: number; owner?: string; name?: string }): boolean {
  return h.ids.has(r.id) || (!!r.owner && !!r.name && h.names.has(`${r.owner}/${r.name}`.toLowerCase()));
}

/** Drops hidden items and renumbers ranks so lists stay 1..n. */
function clean<T extends { id: number; owner: string; name: string; rank: number }>(items: readonly T[], h: HiddenSet): T[] {
  const kept = items.filter((i) => !isHidden(h, i));
  return kept.length === items.length ? (items as T[]) : kept.map((i, n) => ({ ...i, rank: n + 1 }));
}

export function filterHidden(
  parts: { rankings: Ranking[]; digests: Digest[]; dailyExports: DailyExport[] },
  h: HiddenSet,
): { rankings: Ranking[]; digests: Digest[]; dailyExports: DailyExport[]; removed: number } {
  let removed = 0;
  const rankings = parts.rankings.map((r) => {
    const items = clean(r.items, h);
    removed += r.items.length - items.length;
    return items === r.items ? r : { ...r, items };
  });
  const digests = parts.digests.map((d) => {
    const items = clean(d.items, h);
    return items === d.items ? d : { ...d, items };
  });
  const dailyExports = parts.dailyExports.map((e) => {
    if (!e.rows.some((r) => h.ids.has(r.repoId))) return e;
    const byPeriod = new Map<string, DailyExport["rows"]>();
    for (const r of e.rows) if (!h.ids.has(r.repoId)) byPeriod.set(r.period, [...(byPeriod.get(r.period) ?? []), r]);
    const rows = [...byPeriod.values()].flatMap((rs) => rs.sort((a, b) => a.rank - b.rank).map((r, n) => ({ ...r, rank: n + 1 })));
    return { ...e, rows };
  });
  return { rankings, digests, dailyExports, removed };
}

/** The repo's own text matches the content filter (and it isn't allowed by hand). */
export function contentFiltered(r: FilterText & { id: number; owner: string; name: string }, filter: ContentFilter, allowed: HiddenSet = NO_HIDDEN): boolean {
  return !isHidden(allowed, r) && contentFilterHit(r, filter) !== null;
}

/** Topic slugs that match the content filter get no page and aren't listed or searchable. */
export const topicFiltered = (topic: string, filter: ContentFilter) => topicFilterHit(topic, filter) !== null;

export function mergeHidden(...sets: HiddenSet[]): HiddenSet {
  return { ids: new Set(sets.flatMap((s) => [...s.ids])), names: new Set(sets.flatMap((s) => [...s.names])) };
}

/**
 * Everything the site hides at this build: spam/blocklist/review band (`hidden`, from SQL),
 * content-filtered repos found among the page candidates (`filtered`), and any ranking or
 * digest item whose own text matches the filter (covers old digests whose repos are no longer in
 * D1). Repos allowed by hand are never added by the filter.
 */
export function siteFilter(parts: {
  hidden: HiddenSet;
  filtered: HiddenSet;
  allowed: HiddenSet;
  rankings: readonly Ranking[];
  digests: readonly Digest[];
  filter: ContentFilter;
}): { hidden: HiddenSet; contentFiltered: number } {
  const rows: { id: number; full_name: string }[] = [];
  for (const list of [...parts.rankings.map((r) => r.items), ...parts.digests.map((d) => d.items)]) {
    for (const i of list) if (contentFiltered(i, parts.filter, parts.allowed)) rows.push({ id: i.id, full_name: `${i.owner}/${i.name}` });
  }
  const fromItems = hiddenSet(rows);
  const content = mergeHidden(parts.filtered, fromItems);
  return { hidden: mergeHidden(parts.hidden, content), contentFiltered: content.ids.size };
}

export { normalizeRepoRef } from "./repo-ref";

/** 16 hex chars of SHA-256 over the lower-cased full name (same as the browser check in retired-repo.tsx). */
export function hiddenHash(fullName: string): string {
  return createHash("sha256").update(fullName.toLowerCase()).digest("hex").slice(0, 16);
}

export function hiddenHashes(h: HiddenSet): string[] {
  return [...h.names].map(hiddenHash).sort();
}
