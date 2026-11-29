/**
 * Hidden repos: spam-flagged (repos.is_spam, see jobs/lib/spam.ts) or on the manual blocklist
 * (repo_blocklist, `npm run hide`). The single place that decides what "hidden" means:
 *  - SQL: VISIBLE_REPO_SQL for every repos query that feeds a public surface;
 *  - snapshot: filterHidden() drops hidden repos from stored rankings, digests and exports, so a
 *    deploy-only rebuild hides a repo without waiting for the next rank run.
 * Pure (no I/O); the queries live in lib/db/public.ts.
 */
import { createHash } from "node:crypto";
import type { Digest, Ranking } from "@/lib/db/public";
import type { DailyExport } from "./types";

const MODERATED = (action: "hide" | "allow") =>
  `EXISTS (SELECT 1 FROM repo_blocklist b WHERE b.action = '${action}' AND (b.full_name = repos.full_name OR b.repo_id = repos.id))`;

/**
 * Condition on a `repos` row: not blocklisted (by id or lower-cased full name), and not spam
 * unless allowed by hand.
 */
export const VISIBLE_REPO_SQL = `(is_spam = 0 OR ${MODERATED("allow")}) AND NOT ${MODERATED("hide")}`;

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

/** Normalises `owner/name`, `https://github.com/owner/name(.git)(/…)` to lower-cased `owner/name`. */
export function normalizeRepoRef(input: string): string | null {
  const s = input.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/^github\.com\//i, "");
  const m = s.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:\.git)?(?:[/?#].*)?$/);
  if (!m) return null;
  const name = m[2].replace(/\.git$/i, "");
  if (name === "." || name === "..") return null;
  return `${m[1]}/${name}`.toLowerCase();
}

/** 16 hex chars of SHA-256 over the lower-cased full name (same as the browser check in retired-repo.tsx). */
export function hiddenHash(fullName: string): string {
  return createHash("sha256").update(fullName.toLowerCase()).digest("hex").slice(0, 16);
}

export function hiddenHashes(h: HiddenSet): string[] {
  return [...h.names].map(hiddenHash).sort();
}
