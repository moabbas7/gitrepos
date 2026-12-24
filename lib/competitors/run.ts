/**
 * The competitors step of the learning run (jobs/competitors.ts run): takes over what the reader
 * left, reads the trending page, writes the day's Competitors text. It runs before the learning
 * step and shares nothing with it but the stored text (competitor_analysis), so whatever happens
 * here, learning goes on. dry run: everything is read and computed, nothing is written.
 */
import { contentFilterHit, type ContentFilter } from "@/lib/content-filter";
import { inClauseChunks, placeholders } from "@/lib/db/limits";
import type { Db } from "@/lib/db/types";
import { loadPosts } from "@/lib/learning/store";
import { ukDate } from "@/lib/reels/time";
import { VISIBLE_REPO_SQL } from "@/lib/site-data/hidden";
import { explainAccount, explainComparison, guardFor, type AskOptions } from "./analyse";
import { competitorBrief } from "./brief";
import type { CompetitorsConfig } from "./config";
import { SiteError } from "./site";
import { accountStats, compareWithOurs, linkedRepos, ourStats, projectNames, type KnownRepo } from "./stats";
import { claimReads, KEEP_DAYS, latestPosts, loadBrief, pruneCompetitors, readsOf, saveAnalysis, savePosts, saveRead, saveSiteRepos, siteRepos } from "./store";
import { igSource, siteSource, type CompetitorPost, type CompetitorPostType, type ReadRow } from "./types";

export interface CompetitorDeps {
  db: Db;
  cfg: CompetitorsConfig;
  now: () => Date;
  dryRun: boolean;
  /** The reader's out.json, parsed; null when there is none. */
  output: unknown;
  site: (url: string) => Promise<string[]>;
  filter: ContentFilter;
  gemini?: AskOptions;
}

/** Accounts nobody has tried yet today, marked as started. A dry run marks nothing. */
export async function dueAccounts(db: Db, cfg: CompetitorsConfig, now: Date, dryRun: boolean): Promise<string[]> {
  if (cfg.competitors === "off") return [];
  const day = ukDate(now);
  const sources = cfg.accounts.map(igSource);
  const tried = new Set((await readsOf(db, day)).map((r) => r.source));
  const due = dryRun ? sources.filter((s) => !tried.has(s)) : await claimReads(db, day, sources, now);
  return cfg.accounts.filter((a) => due.includes(igSource(a)));
}

const int = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const TYPES: readonly CompetitorPostType[] = ["reel", "carousel", "photo"];

/** One account of out.json, checked field by field. */
export function parseAccount(raw: unknown, account: string, day: string): { read: ReadRow; posts: CompetitorPost[] } {
  const a = (raw && typeof raw === "object" ? raw : { error: "no_output" }) as { followers?: unknown; posts?: unknown; error?: unknown; method?: unknown };
  const posts = (Array.isArray(a.posts) ? (a.posts as Record<string, unknown>[]) : []).flatMap((p): CompetitorPost[] => {
    const type = TYPES.find((t) => t === p?.type);
    if (!type || typeof p.shortcode !== "string" || !/^[\w-]{5,40}$/.test(p.shortcode) || typeof p.date !== "string" || Number.isNaN(Date.parse(p.date))) return [];
    return [{ account, shortcode: p.shortcode, type, postedAt: new Date(p.date).toISOString(), caption: typeof p.caption === "string" ? p.caption.slice(0, 5000) : "", views: type === "reel" ? int(p.views) : null, likes: int(p.likes), comments: int(p.comments), hashtags: Array.isArray(p.hashtags) ? p.hashtags.filter((h): h is string => typeof h === "string").slice(0, 60) : [], day }];
  });
  const reason = typeof a.error === "string" && /^\w{1,40}$/.test(a.error) ? a.error : null;
  const method = a.method === "instaloader" || a.method === "camoufox" ? a.method : null;
  return { posts, read: { source: igSource(account), status: !posts.length ? "failed" : reason ? "partial" : "ok", method, posts: posts.length, followers: int(a.followers), reason: reason ?? (posts.length ? null : "no_posts") } };
}

async function knownRepos(db: Db, posts: readonly CompetitorPost[], site: readonly string[], filter: ContentFilter) {
  interface Row { full_name: string; owner: string; name: string; description: string | null; summary: string | null; language: string | null; topics: string; stars: number; visible: number }
  const SQL = `SELECT full_name, owner, name, description, summary, language, topics, stars, (${VISIBLE_REPO_SQL}) AS visible FROM repos WHERE`;
  const known = new Map<string, KnownRepo>();
  const add = (r: Row) => {
    const topics = JSON.parse(r.topics) as string[];
    known.set(r.full_name, { fullName: r.full_name, language: r.language, topics, safe: r.visible === 1 && !contentFilterHit({ ...r, topics }, filter) });
  };
  const full = [...new Set([...posts.flatMap((p) => linkedRepos(p.caption)), ...site])];
  for (const c of inClauseChunks(full)) (await db.all<Row>(`${SQL} full_name IN (${placeholders(c)})`, c)).forEach(add);

  // A bare project name counts only when it can be nothing else: one well-known repo has it.
  const byName = new Map<string, string>();
  const rows: Row[] = [];
  for (const c of inClauseChunks([...new Set(posts.flatMap((p) => projectNames(p.caption)))])) rows.push(...(await db.all<Row>(`${SQL} stars >= 500 AND lower(name) IN (${placeholders(c)})`, c)));
  for (const r of rows) {
    if (rows.filter((x) => x.name.toLowerCase() === r.name.toLowerCase()).length > 1) continue;
    byName.set(r.name.toLowerCase(), r.full_name);
    add(r);
  }
  return { known, byName };
}

export interface CompetitorResult {
  reads: ReadRow[];
  /** "new" | "there already" */
  brief: string;
  /** Fixed texts and statuses only: the job log is public. */
  notes: string[];
  text: string;
}

export async function runCompetitors(d: CompetitorDeps): Promise<CompetitorResult | null> {
  if (d.cfg.competitors === "off") return null;
  const now = d.now();
  const day = ukDate(now);
  const before = await readsOf(d.db, day);
  const reads: ReadRow[] = [];
  const fresh: CompetitorPost[] = [];

  // 1. What the reader left, for the accounts it was sent to.
  const out = (d.output && typeof d.output === "object" ? d.output : {}) as Record<string, unknown>;
  for (const a of d.cfg.accounts) {
    const old = before.find((r) => r.source === igSource(a));
    if (old && old.status !== "started") {
      reads.push(old);
      continue;
    }
    const { read, posts } = parseAccount(Object.hasOwn(out, a) ? out[a] : null, a, day);
    fresh.push(...posts);
    reads.push(read);
    if (!d.dryRun) {
      await savePosts(d.db, posts);
      await saveRead(d.db, day, read, now);
    }
  }

  // 2. Their trending page.
  const source = siteSource(d.cfg.site);
  const oldSite = before.find((r) => r.source === source);
  let today: string[] = [];
  if (oldSite && oldSite.status === "ok") reads.push(oldSite);
  else {
    let read: ReadRow;
    try {
      today = await d.site(d.cfg.site);
      read = { source, status: "ok", method: "http", posts: today.length, followers: null, reason: null };
    } catch (e) {
      read = { source, status: "failed", method: "http", posts: 0, followers: null, reason: e instanceof SiteError ? e.code : "error" };
    }
    reads.push(read);
    if (!d.dryRun) {
      if (today.length) await saveSiteRepos(d.db, day, source, today);
      await saveRead(d.db, day, read, now);
    }
  }
  if (!d.dryRun) await pruneCompetitors(d.db, day);

  // 3. The text, once a day.
  const there = await loadBrief(d.db, day);
  if (there !== null && !d.dryRun) return { reads, brief: "there already", notes: [], text: there };
  const stored = await latestPosts(d.db, day);
  const by = new Map([...stored, ...fresh].map((p) => [`${p.account}/${p.shortcode}`, p]));
  const cutoff = now.getTime() - KEEP_DAYS * 86_400_000;
  const posts = [...by.values()].filter((p) => d.cfg.accounts.includes(p.account) && Date.parse(p.postedAt) >= cutoff);
  const site = [...new Set([...today, ...(await siteRepos(d.db, day))])];
  const { known, byName } = await knownRepos(d.db, posts, site, d.filter);
  const accounts = await Promise.all(
    d.cfg.accounts.map(async (account) => {
      const read = reads.find((r) => r.source === igSource(account));
      const followers = read?.followers ?? (await d.db.first<{ followers: number }>("SELECT followers FROM competitor_reads WHERE source = ? AND followers IS NOT NULL ORDER BY day DESC LIMIT 1", [igSource(account)]))?.followers ?? null;
      return accountStats({ account, followers, posts, known, byName, now });
    }),
  );
  const ours = ourStats(await loadPosts(d.db, now, KEEP_DAYS));
  const comparison = compareWithOurs(accounts, site, ours, known, d.filter);

  const guard = guardFor(posts.map((p) => p.caption), [...known.values()].filter((r) => r.safe).map((r) => r.fullName), d.filter);
  const notes: string[] = [];
  const explained: Parameters<typeof competitorBrief>[0]["accounts"] = [];
  for (const stats of accounts) {
    // Without a post to compare there is nothing to explain.
    const x = stats.posts.some((p) => p.ratio !== null) ? await explainAccount(stats, guard, d.gemini) : null;
    if (x?.reason) notes.push(`${stats.account}: ${x.reason}`);
    explained.push({ stats, notes: x?.notes ?? null });
  }
  const x = accounts.some((a) => a.posts.some((p) => p.ratio !== null)) ? await explainComparison(accounts, ours, comparison, guard, d.gemini) : null;
  if (x?.reason) notes.push(`comparison: ${x.reason}`);
  const text = competitorBrief({ accounts: explained, reads, site: { host: new URL(d.cfg.site).host, read: reads.at(-1)!.status === "ok" }, ours, comparison, notes: x?.notes ?? null });
  if (!d.dryRun) {
    const data = { accounts: accounts.map((a) => ({ ...a, posts: undefined, top: a.top.map((p) => ({ shortcode: p.shortcode, ratio: p.ratio })) })), comparison, explained: explained.map((e) => e.notes), notes: x?.notes ?? null };
    await saveAnalysis(d.db, day, text, data, now);
  }
  return { reads, brief: "new", notes, text };
}

/** Summary for the public Actions log: counts, methods and fixed reason codes. */
export function competitorLines(r: CompetitorResult | null, dryRun: boolean): string[] {
  if (!r) return ["### Competitors", "", "Switched off in config/competitors.json."];
  return [
    `### Competitors${dryRun ? " (dry run: nothing written)" : ""}`,
    "",
    ...r.reads.map((x) => `- **${x.source}:** ${x.status}, ${x.posts} read${x.method ? ` with ${x.method}` : ""}${x.reason ? ` (${x.reason})` : ""}`),
    `- **Text for the brief:** ${r.brief}, ${r.text.length} characters`,
    ...r.notes.map((n) => `- **AI notes missing:** ${n}`),
  ];
}
