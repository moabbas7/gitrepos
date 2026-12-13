/**
 * Runs the spam guard (jobs/lib/spam.ts) for a set of repos and stores the verdicts in the
 * metadata cache. Used hourly by rank (new entrants near the top of the lists) and every 6h by
 * refresh-metadata (the biggest movers). Hidden and review-band repos are written to the
 * Actions run summary so they can be checked by hand.
 */
import { appendFileSync } from "node:fs";
import type { GitHub } from "./github";
import type { RankedList } from "./rank-core";
import { verdictFromSignals, verdictIsFresh } from "./spam";
import type { MetaCache, RepoMeta } from "./types";

export interface SpamCheckResult {
  checked: number;
  /** Ids that got a verdict this run. */
  ids: number[];
  hidden: RepoMeta[];
  review: RepoMeta[];
  /** How many repos were sent to the check. */
  requested: number;
  /** GraphQL errors (deduplicated). Non-empty = some verdicts are missing; reported loudly. */
  errors: string[];
}

/** Ids worth checking: present, not missing, without a fresh verdict. Keeps the given order. */
export function needsSpamCheck(cache: MetaCache, ids: readonly number[], now: Date): number[] {
  return ids.filter((id) => cache[id] && !cache[id].missing && !verdictIsFresh(cache[id].spam, now));
}

export async function runSpamCheck(gh: GitHub, cache: MetaCache, ids: readonly number[], now: Date): Promise<SpamCheckResult> {
  const out: SpamCheckResult = { checked: 0, ids: [], hidden: [], review: [], requested: ids.length, errors: [] };
  if (!gh.enabled || !ids.length) return out;
  const signals = await gh.spamSignals(ids.map((id) => ({ id, fullName: `${cache[id].owner}/${cache[id].name}` })));
  out.errors = [...gh.spamErrors];
  for (const [id, s] of signals) {
    const v = verdictFromSignals(s, now);
    cache[id] = { ...cache[id], spam: v };
    out.checked++;
    out.ids.push(id);
    if (v.level === "hide") out.hidden.push(cache[id]);
    else if (v.level === "review") out.review.push(cache[id]);
  }
  return out;
}

/** Markdown for $GITHUB_STEP_SUMMARY (also printed to the log). Empty when there's nothing to say. */
export function spamSummary(job: string, r: SpamCheckResult): string {
  const missing = r.requested - r.checked;
  const problems =
    r.errors.length || (r.requested > 0 && r.checked === 0)
      ? [
          `**Spam guard problem:** ${r.checked} of ${r.requested} repos got a verdict (${missing} missing).`,
          ...r.errors.slice(0, 5).map((e) => `- \`${e.replace(/`/g, "'")}\``),
          ``,
        ]
      : [];
  if (!r.hidden.length && !r.review.length && !problems.length) return "";
  const row = (m: RepoMeta) =>
    `| [${m.owner}/${m.name}](https://github.com/${m.owner}/${m.name}) | ${m.spam?.score ?? "?"} | ${(m.spam?.reasons ?? []).join("; ").replace(/\|/g, "/")} |`;
  const table =
    r.hidden.length || r.review.length
      ? [
          `${r.hidden.length} hidden (score ≥ 6), ${r.review.length} to review (score 4–5). ` +
            `Hide a review repo with \`npm run hide -- owner/name --reason "…"\` or the hide-repo workflow.`,
          ``,
          `| Repo | Score | Reasons |`,
          `|---|---:|---|`,
          ...r.hidden.map((m) => row(m).replace("| ", "| 🚫 ")),
          ...r.review.map(row),
          ``,
        ]
      : [];
  return [`### Spam guard (${job})`, ``, ...problems, ...table].join("\n");
}

export function reportSpam(job: string, r: SpamCheckResult, log: (...a: unknown[]) => void): void {
  const md = spamSummary(job, r);
  if (!md) return;
  log(md);
  if (r.errors.length || (r.requested > 0 && r.checked === 0)) {
    // A workflow annotation, so a silent spam guard can't go unnoticed again.
    console.log(`::warning title=Spam guard (${job})::${r.checked}/${r.requested} verdicts; ${(r.errors[0] ?? "no verdicts returned").replace(/[\r\n]+/g, " ")}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

/** Ids from the all-language lists with rank <= maxRank, best rank first. */
export function topRankedIds(lists: readonly RankedList[], maxRank: number): number[] {
  const best = new Map<number, number>();
  for (const l of lists) {
    if (l.language !== "all") continue;
    for (const i of l.items) if (i.rank <= maxRank) best.set(i.id, Math.min(best.get(i.id) ?? Infinity, i.rank));
  }
  return [...best.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([id]) => id);
}
