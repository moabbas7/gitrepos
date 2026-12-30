/**
 * Build-time data snapshot -> .data/site.json. Public pages are prerendered from this file, so a
 * page view never touches D1. Runs before `build:static` and `opennextjs-cloudflare build`
 * (hourly in CI). Logged to job_runs as "build-snapshot".
 *
 * Which repo pages exist is decided by jobs/lib/pages.ts (pinned → ranked → previously published
 * → fill, within the asset-file budget). Newly built repos get repos.first_published_at, so their
 * pages stay up after they leave the lists.
 *
 * D1 reads per run: candidates (every repo the site may show, with the text the content filter reads) + built repos + rankings +
 * topics + digests + social_posts (last 14 days, for /latest). Star history (90 days × built repos) and the 30-day ranking history change
 * once a day, so they're cached in .data/ (persisted between CI runs with actions/cache) and only
 * re-read when the latest ranking_history date changes.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoByFullName, getRepoHistory, getReposByIds, latestRankingHistoryDate, listRankingHistory, trackingSince } from "@/lib/db/public";
import { liveLaunchesBetween, publicShorts } from "@/lib/extras/store";
import { postsBetween } from "@/lib/social/store";
import { filterHidden, hiddenHashes } from "@/lib/site-data/hidden";
import { publicVideosSince } from "@/lib/longform/store";
import { liveReelsBetween } from "@/lib/reels/journal";
import { buildLatest, LATEST_DAYS, repoFromUrl } from "@/lib/site-data/latest";
import { repoPath } from "@/lib/site-data/load";
import type { DailyExport, SiteSnapshot } from "@/lib/site-data/types";
import { config } from "../jobs/lib/config";
import { main } from "../jobs/lib/job-run";
import { markPublished } from "../jobs/lib/pages";
import { siteContent } from "../jobs/lib/site-content";

const OUT_DIR = ".data";
const HISTORY_DAYS = 90;
const EXPORT_DAYS = 30;

/** Reads `.data/<prefix>-<key>.json` if present, else computes it; drops older keys. */
async function dailyCache<T>(prefix: string, key: string, compute: (prev: T | null) => Promise<T>): Promise<T> {
  const path = join(OUT_DIR, `${prefix}-${key}.json`);
  const prev = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  const value = await compute(prev);
  for (const f of readdirSync(OUT_DIR)) if (f.startsWith(`${prefix}-`) && f.endsWith(".json") && f !== `${prefix}-${key}.json`) rmSync(join(OUT_DIR, f));
  writeFileSync(path, JSON.stringify(value));
  return value;
}

main("build-snapshot", async (ctx) => {
  const now = new Date();
  const nowIso = now.toISOString();
  const db = ctx.db;
  mkdirSync(OUT_DIR, { recursive: true });

  const content = await siteContent(db, now, { maxFiles: config.maxAssetFiles, maxPrebuilt: config.maxPrebuiltRepos });
  const { pages, repos, topics, digests, hidden, contentFiltered } = content;
  const { selection } = pages;
  const [since, latest] = await Promise.all([trackingSince(db), latestRankingHistoryDate(db)]);

  // Star history: cached per ranking_history date; only fetch repos not already cached.
  const key = latest ?? "none";
  const sinceDate = new Date(now.getTime() - HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
  let fetched = 0;
  const history = await dailyCache<SiteSnapshot["history"]>("history", key, async (prev) => {
    const h = prev ?? {};
    const missing = repos.map((r) => r.id).filter((id) => !h[id]);
    fetched = missing.length;
    for (const [id, pts] of await getRepoHistory(db, missing, sinceDate)) h[id] = pts;
    return h;
  });

  // CC0 export: last 30 days of the all-language Trending lists.
  const dailyExports = await dailyCache<DailyExport[]>("exports", key, async (prev) => {
    if (prev) return prev;
    const from = new Date(now.getTime() - EXPORT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const byDate = new Map<string, DailyExport>();
    for (const r of await listRankingHistory(db, from)) {
      const d = byDate.get(r.date) ?? { date: r.date, rows: [] };
      d.rows.push({ period: r.period, rank: r.rank, repoId: r.repo_id, gained: r.gained });
      byDate.set(r.date, d);
    }
    return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
  });

  // Record first publication (a few writes per hour; budget-checked, retried next build if skipped).
  const marked = await markPublished(db, selection.newlyPublished, nowIso, ctx.budget);
  if (marked < selection.newlyPublished.length) ctx.setStatus("partial");

  const dailyVisible = filterHidden({ rankings: [], digests: [], dailyExports }, hidden).dailyExports;

  // /latest: carousels of the last 14 days, and upcoming ones already generated (about 3 h ahead of
  // their slot), so a post is on the site before it goes out. One small social_posts read.
  const posts = await postsBetween(db, new Date(now.getTime() - LATEST_DAYS * 86_400_000), new Date(now.getTime() + 2 * 86_400_000));
  const builtPaths = new Set(repos.map((r) => repoPath(r.owner, r.name)));
  const builtById = new Map(repos.map((r) => [r.id, r]));
  // Live launch posts (never dry-run ones).
  const launches = (
    await liveLaunchesBetween(db, new Date(now.getTime() - LATEST_DAYS * 86_400_000), new Date(now.getTime() + 2 * 86_400_000)).catch((e) => {
      console.warn(`[build-snapshot] launch_posts unavailable: ${(e as Error)?.message ?? e}`);
      return [];
    })
  ).map((l) => ({
    id: l.id,
    slotAt: l.slot_at,
    title: l.title,
    sourceUrl: l.source_url,
    sourceLabel: l.source_label,
    coverUrl: (JSON.parse(l.slide_urls) as string[])[0] ?? null,
    repos: JSON.parse(l.repos) as { id: number; fullName: string }[],
  }));
  // Weekly long-form videos confirmed public on YouTube.
  const videos = await publicVideosSince(db, new Date(now.getTime() - LATEST_DAYS * 86_400_000)).catch((e) => {
    console.warn(`[build-snapshot] longform_videos unavailable: ${(e as Error)?.message ?? e}`);
    return [];
  });
  const missing = [...new Set([...posts, ...launches, ...videos].flatMap((p) => p.repos.map((r) => r.id)))].filter((id) => !builtById.has(id));
  const info = new Map<number, { summary: string | null; description: string | null }>();
  for (const r of repos) info.set(r.id, { summary: r.summary, description: r.description });
  for (const r of missing.length ? await getReposByIds(db, missing) : []) info.set(r.id, { summary: r.summary, description: r.description });
  // Live reels scheduled in Buffer (reels_journal), with their one repo looked up by name.
  const reels = await liveReelsBetween(db, new Date(now.getTime() - LATEST_DAYS * 86_400_000), new Date(now.getTime() + 2 * 86_400_000)).catch((e) => {
    console.warn(`[build-snapshot] reels_journal unavailable: ${(e as Error)?.message ?? e}`);
    return [];
  });
  // Their YouTube Shorts once public (uploaded with the YouTube API).
  const shorts = await publicShorts(db, new Date(now.getTime() - LATEST_DAYS * 86_400_000)).catch((e) => {
    console.warn(`[build-snapshot] channel_posts unavailable: ${(e as Error)?.message ?? e}`);
    return new Map<string, string>();
  });
  const reelRepos = new Map<string, { id: number; summary: string | null; description: string | null }>();
  for (const r of reels) {
    const parsed = r.repoUrl ? repoFromUrl(r.repoUrl) : null;
    if (!parsed || reelRepos.has(parsed.join("/").toLowerCase())) continue;
    const row = await getRepoByFullName(db, parsed[0], parsed[1]);
    if (row) reelRepos.set(parsed.join("/").toLowerCase(), { id: row.id, summary: row.summary, description: row.description });
  }
  const latestPosts = buildLatest(posts, {
    now,
    hidden,
    info,
    onSite: (o, n) => builtPaths.has(repoPath(o, n)),
    launches,
    videos,
    reels: reels.filter((r) => r.slotAt && r.repoUrl).map((r) => ({ folder: r.folder, slotAt: r.slotAt!, repoUrl: r.repoUrl!, title: r.title, thumbnailUrl: r.thumbnailUrl, youtubeId: shorts.get(r.folder) ?? null })),
    reelRepos,
  });

  const keep = new Set(repos.map((r) => String(r.id)));
  const computed = pages.rankings.map((r) => r.computedAt).sort();
  const snapshot: SiteSnapshot = {
    version: 2,
    generatedAt: nowIso,
    trackingSince: since,
    rankingsComputedAt: computed.at(-1) ?? null,
    stats: {
      trackedRepos: pages.trackedRepos,
      builtRepos: repos.length,
      retiredRepos: selection.retired.length,
      rankedLists: pages.rankings.length,
      pageBudget: pages.budget,
    },
    rankings: content.rankings,
    repos,
    topics,
    digests,
    history: Object.fromEntries(Object.entries(history).filter(([id]) => keep.has(id))),
    dailyExports: dailyVisible,
    hiddenHashes: hiddenHashes(hidden),
    latestPosts,
  };
  writeFileSync(join(OUT_DIR, "site.json"), JSON.stringify(snapshot));

  const reasons: Record<string, number> = {};
  for (const r of repos) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  Object.assign(ctx.meta, {
    built: repos.length,
    reasons,
    retired: selection.retired.length,
    newlyPublished: selection.newlyPublished.length,
    marked,
    budget: pages.budget,
    lists: pages.rankings.length,
    historyKey: key,
    historyFetched: fetched,
    hidden: hidden.names.size,
    contentFiltered,
    hiddenListItemsRemoved: content.removed,
    latestPosts: latestPosts.length,
  });
  ctx.setSource(ctx.jobDb.mode);
  ctx.log(
    `${repos.length} repo pages (${JSON.stringify(reasons)}), ${selection.retired.length} retired, budget ${pages.budget}, ` +
      `${pages.rankings.length} lists, ${topics.length} topics, ${digests.length} digests, history ${key} (${fetched} fetched)`,
  );
});
