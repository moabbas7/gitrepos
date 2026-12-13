/**
 * rank (hourly, after ingest):
 *  1. Measure: fresh star counts (GraphQL, 100/query) for the top movers and for repos the GH
 *     Archive sample says are getting attention. Each fetch adds a star-history point.
 *  2. If GH Archive is stale (> FALLBACK_AFTER_HOURS), discover repos via GitHub Search instead.
 *  3. Rank Today / Week / Month × Trending / Rising / New for 'all' + top languages, from real gains.
 *     Blocklisted repos are left out; new entrants near the top get a spam check first.
 *  4. Upsert one D1 row per list (JSON payload); insert newly ranked repos into `repos`.
 * Never wipes: with no data, or an empty main list, existing rankings are left untouched.
 */
import { listModeration } from "@/lib/db/public";
import type { Statement } from "@/lib/db/types";
import { isHidden } from "@/lib/site-data/hidden";
import { config } from "./lib/config";
import { DataStore } from "./lib/data-store";
import { discoverViaSearch } from "./lib/discovery";
import { loadMeta, loadStars, saveMeta, saveStars } from "./lib/files";
import { GitHub } from "./lib/github";
import { main } from "./lib/job-run";
import { fitPayload } from "./lib/payload";
import { archiveLagHours, buildCandidates, fetchAndRecord, gainsFor, isStale, loadSample } from "./lib/pipeline";
import { DEFAULT_RANK_CONFIG, rankAll } from "./lib/rank-core";
import { syncRepos, syncSpamVerdicts } from "./lib/repo-sync";
import { needsSpamCheck, reportSpam, runSpamCheck, topRankedIds, type SpamCheckResult } from "./lib/spam-check";
import type { MetaCache, RepoMeta } from "./lib/types";
import { topSampled } from "./lib/windows";

const HOURLY_TOP_MOVERS = 800;
/** Spam-check repos within this rank of any all-language list… */
const SPAM_CHECK_TOP = 100;
/** …at most this many per run (≈1 GraphQL point per 5 repos), best-ranked first. */
const SPAM_CHECK_PER_RUN = 150;

/** Checked repos that came out clean (their row may still say is_spam = 1 from an older verdict). */
function spamOk(r: SpamCheckResult, cache: MetaCache): RepoMeta[] {
  const flagged = new Set([...r.hidden, ...r.review].map((m) => m.id));
  return r.ids.filter((id) => !flagged.has(id) && cache[id]).map((id) => cache[id]);
}
const HOURLY_SAMPLE_NEW = 400;

main("rank", async (ctx) => {
  const now = new Date();
  const store = new DataStore();
  const cache = loadMeta(store);
  const hist = loadStars(store);
  const sample = loadSample(store, now, 24);
  const gh = new GitHub({ log: ctx.log });

  // 1. Measure top movers (by last known gains) + sampled repos not measured in the last hour.
  const before = gainsFor(hist, cache, now);
  const movers = [...before.values()]
    .sort((a, b) => b.gains.today - a.gains.today || b.gains.week - a.gains.week)
    .slice(0, HOURLY_TOP_MOVERS)
    .map((g) => g.id);
  const sampled = topSampled(sample, HOURLY_SAMPLE_NEW * 2).filter((id) => isStale(cache[id], now, 1)).slice(0, HOURLY_SAMPLE_NEW);
  const toFetch = [...new Set([...movers, ...sampled])].filter((id) => isStale(cache[id], now, 0.75));
  const fetched = await fetchAndRecord(gh, cache, hist, sample, toFetch, now);

  // 2. Fallback discovery when GH Archive is behind.
  const lag = archiveLagHours(store, now);
  let discovery = null;
  if (lag > config.fallbackAfterHours && gh.enabled) discovery = await discoverViaSearch(gh, cache, hist, now);

  if (fetched || discovery) {
    saveMeta(store, cache);
    saveStars(store, hist);
  }

  // 3. Rank (blocklisted repos never enter a list)
  const gained = gainsFor(hist, cache, now);
  const mod = await listModeration(ctx.db);
  const rankNow = () => {
    const c = buildCandidates(gained, cache)
      .filter((x) => !isHidden(mod.hidden, x.meta))
      // Allowed by hand: the spam guard's verdict doesn't apply.
      .map((x) => (x.meta.spam?.isSpam && isHidden(mod.allowed, x.meta) ? { ...x, meta: { ...x.meta, spam: { ...x.meta.spam, isSpam: false } } } : x));
    return { cands: c, lists: rankAll(c, now, DEFAULT_RANK_CONFIG) };
  };
  let { cands, lists } = rankNow();

  // 3b. Spam guard for new entrants near the top, so a lure can't sit at #1 until the 6-hourly
  // metadata refresh. Repos it hides drop out of this run's lists.
  const spam = await runSpamCheck(gh, cache, needsSpamCheck(cache, topRankedIds(lists, SPAM_CHECK_TOP), now).filter((id) => !isHidden(mod.allowed, cache[id])).slice(0, SPAM_CHECK_PER_RUN), now);
  if (spam.checked) {
    saveMeta(store, cache);
    ({ cands, lists } = rankNow());
  }
  reportSpam("rank", spam, ctx.log);
  const primary = lists.find((l) => l.listType === "trending" && l.period === "today" && l.language === "all");
  Object.assign(ctx.meta, {
    measured: fetched,
    tracked: Object.keys(hist).length,
    candidates: cands.length,
    archiveLagHours: Number.isFinite(lag) ? Math.round(lag * 10) / 10 : null,
    discovery,
    spamChecked: spam.checked,
    spamRequested: spam.requested,
    spamErrors: spam.errors.slice(0, 3),
    spamHidden: spam.hidden.length,
    spamReview: spam.review.length,
    blocklisted: mod.hidden.names.size,
    githubPoints: gh.pointsUsed,
  });
  if (!primary?.items.length) {
    ctx.setStatus(gh.enabled ? "partial" : "skipped");
    ctx.log(`no rankable candidates yet (tracked=${Object.keys(hist).length}) — keeping existing rankings`);
    return;
  }

  // 4. Write
  const source = discovery ? "search" : "gharchive";
  const computedAt = now.toISOString();
  const stmts: Statement[] = lists.map((l) => {
    const { json, count } = fitPayload(l);
    return {
      sql: `INSERT INTO rankings (list_type, period, language, payload, item_count, source, computed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (list_type, period, language) DO UPDATE SET
              payload = excluded.payload, item_count = excluded.item_count,
              source = excluded.source, computed_at = excluded.computed_at`,
      params: [l.listType, l.period, l.language, json, count, source, computedAt],
    };
  });
  await ctx.db.batch(stmts);

  const rankToday = new Map(primary.items.map((i) => [i.id, i.rank]));
  const byId = new Map(cands.map((c) => [c.meta.id, c]));
  const rankedIds = [...new Set(lists.flatMap((l) => l.items.map((i) => i.id)))];
  const sync = await syncRepos(
    ctx.db,
    rankedIds.map((id) => ({ meta: byId.get(id)!.meta, gains: byId.get(id)!.gains, rankToday: rankToday.get(id) ?? null })),
    now,
    { insertOnly: true },
  );
  // Verdicts for repos already in D1 (hidden ones lose their page at the next build).
  const spamRows = await syncSpamVerdicts(ctx.db, [...spam.hidden, ...spam.review, ...spamOk(spam, cache)]);
  Object.assign(ctx.meta, { lists: lists.length, reposInserted: sync.inserted, spamRowsUpdated: spamRows });
  ctx.setSource(source);
  if (!gh.enabled) ctx.setStatus("partial");
});
