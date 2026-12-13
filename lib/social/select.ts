/**
 * Which repos a carousel may feature (pure, tested). The rules (brand/content-guide.md §5):
 *  - never spam-hidden, blocklisted, review band (4–5) or unscored — a fresh spam verdict with a
 *    score below 4 is required;
 *  - never archived, forks, empty, or matching the content filter;
 *  - only with a usable summary;
 *  - dailies: nothing posted in the last `repeatDays` days, and nothing already used that UK day
 *    (by another daily or the recap). The weekly recap is exempt from the repeat rule.
 */
import { contentFilterHit, type ContentFilter } from "@/lib/content-filter";
import { hasUsableSummary } from "./copy";
import type { SocialRepo } from "./types";

export const REVIEW_SCORE = 4;

export interface Candidate extends SocialRepo {
  isArchived: boolean;
  isFork: boolean;
  isEmpty: boolean;
  /** Spam-hidden (is_spam without an allow entry) or on the manual blocklist. */
  hidden: boolean;
  /** Latest spam score, null if never scored. */
  spamScore: number | null;
  /** The verdict is recent enough to trust (see verdictIsFresh). */
  spamFresh: boolean;
  /** Allowed by hand (repo_blocklist action 'allow'): the spam guard doesn't apply. */
  allowed?: boolean;
}

/** Why a candidate can't be posted, or null if it can. */
export function ineligibleReason(c: Candidate, contentFilter: readonly string[] | ContentFilter): string | null {
  if (c.hidden) return "hidden (spam guard or blocklist)";
  if (c.isArchived || c.isFork || c.isEmpty) return "archived, fork or empty";
  if (!c.allowed) {
    if (c.spamScore === null || !c.spamFresh) return "no fresh spam verdict";
    if (c.spamScore >= REVIEW_SCORE) return `spam score ${c.spamScore} (review band or above)`;
  }
  const hit = contentFilterHit(c, contentFilter);
  if (hit) return `content filter: "${hit}"`;
  if (!hasUsableSummary(c)) return "no usable summary";
  return null;
}

export interface Selection {
  picked: Candidate[];
  /** Candidates looked at and passed over, with the reason (for job logs). */
  skipped: { repo: string; reason: string }[];
  /** Too few eligible repos: the slot is skipped. */
  short: boolean;
}

/**
 * Picks min..max repos in candidate order (best first). `exclude` holds ids that may not be used
 * (recent posts for dailies, same-day posts for both kinds).
 */
export function pickRepos(
  candidates: readonly Candidate[],
  opts: { min: number; max: number; exclude: ReadonlySet<number>; contentFilter: readonly string[] | ContentFilter },
): Selection {
  const picked: Candidate[] = [];
  const skipped: Selection["skipped"] = [];
  const seen = new Set<number>();
  for (const c of candidates) {
    if (picked.length >= opts.max) break;
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const name = `${c.owner}/${c.name}`;
    if (opts.exclude.has(c.id)) {
      skipped.push({ repo: name, reason: "posted recently" });
      continue;
    }
    const why = ineligibleReason(c, opts.contentFilter);
    if (why) skipped.push({ repo: name, reason: why });
    else picked.push(c);
  }
  return { picked: picked.length >= opts.min ? picked : [], skipped, short: picked.length < opts.min };
}

export interface PostedRepo {
  repoId: number;
  slotAt: Date;
  kind: "daily" | "weekly";
  /** UK day of the slot (YYYY-MM-DD). */
  ukDay: string;
}

/**
 * Ids a new post may not use. Dailies: anything posted within `repeatDays` before the slot, plus
 * anything on the same UK day. Weekly: only the same UK day's posts.
 */
export function excludedIds(history: readonly PostedRepo[], slot: { at: Date; kind: "daily" | "weekly"; ukDay: string }, repeatDays: number): Set<number> {
  const from = slot.at.getTime() - repeatDays * 86_400_000;
  const out = new Set<number>();
  for (const h of history) {
    if (h.ukDay === slot.ukDay) out.add(h.repoId);
    else if (slot.kind === "daily" && h.slotAt.getTime() >= from && h.slotAt.getTime() <= slot.at.getTime()) out.add(h.repoId);
  }
  return out;
}
