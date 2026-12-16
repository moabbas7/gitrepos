/**
 * Emits the build's static artifacts into public/ (gitignored) from .data/site.json, so Workers
 * serves them as free static assets — no Worker CPU, no D1:
 *   /lists/<type>-<period>-<lang>.json   tab / language filter / load-more data
 *   /search-index.json                    command palette + /search
 *   /sitemap.xml + /sitemaps/*.xml        split sitemaps
 *   /data/latest.{json,csv}, /data/daily/<date>.{json,csv}   CC0 export
 *   /badge/featured.svg + /badge/<owner>/<name>.svg (ranked repos only)
 *   /og/repo/*.png + /og/page/*.png       pre-generated OG images (cached by content hash)
 *   /hidden.json                          hashed names of hidden repos (the 404 page never links them)
 *   /status.json                          data freshness for the "updated X ago" line (read in the browser)
 *   /latest/<post>.webp                   small cover-slide thumbnails for /latest (cached per post)
 *   /ads.txt                              AdSense publisher line, only when NEXT_PUBLIC_ADSENSE_CLIENT is set
 * Runs after build-snapshot and before the Next build: `npm run build:static`.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ImageResponse } from "next/og";
import { compactNumber } from "@/lib/format";
import { ogFonts } from "@/lib/og/fonts";
import { optimizePng } from "@/lib/og/optimize";
import { OG_SIZE, OG_TEMPLATE_VERSION, PageOg, RepoOg, type PageOgProps, type RepoOgProps } from "@/lib/og/templates";
import { ogSafe, ogSafeText } from "@/lib/og/text";
import { ADSENSE_CLIENT, SITE_URL } from "@/lib/site";
import { badgeSvg, featuredBadgeSvg } from "@/lib/site-data/badge";
import { DEFAULT_OG_COPY, digestCopy, languageCopy, STATIC_COPY, topicCopy } from "@/lib/site-data/copy";
import { toCsv, toJsonExport, type ExportRow } from "@/lib/site-data/export";
import { buildSite, getSite, type Site } from "@/lib/site-data/load";
import { buildSearchIndex } from "@/lib/site-data/search-index";
import { LATEST_THUMB, latestThumbPath } from "@/lib/site-data/latest";
import { buildSitemaps, type SitemapUrl } from "@/lib/site-data/sitemap";
import { EMPTY_SNAPSHOT } from "@/lib/site-data/types";
import { adsTxt } from "@/lib/ads";

const PUBLIC = "public";
/** Everything this script owns inside public/ — wiped and rewritten on every run. */
export const EMITTED = ["lists", "sitemaps", "data", "badge", "og", "latest", "search-index.json", "sitemap.xml", "hidden.json", "status.json", "ads.txt"];
const OG_CACHE = ".data/og-cache";
const THUMB_CACHE = ".data/latest-thumbs";
/** Committed last-resort OG image (used only if even the shared images can't be rendered). */
const OG_STATIC_FALLBACK = "lib/og/fallback.png";

let outDir = PUBLIC;
function write(path: string, body: string | Buffer) {
  const full = join(outDir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

/** Static page paths that go in the sitemap (repo/landing pages are added from the snapshot). */
export const STATIC_PATHS = ["/", "/rising", "/new", "/languages", "/topics", "/digests", "/methodology", "/about", "/contact", "/promote", "/data", "/privacy", "/terms"];

/**
 * lastmod is a date (YYYY-MM-DD), not the hourly build time: sitemaps then change at most once a
 * day, and a repo's lastmod is its own last change (latest daily history point, or last push).
 */
export function sitemapGroups(site: Site): Record<string, SitemapUrl[]> {
  const gen = site.snap.generatedAt.slice(0, 10);
  const lastChange = (r: Site["repos"][number]) => {
    const hist = site.snap.history[r.id];
    const d = [hist?.at(-1)?.[0], r.pushedAt?.slice(0, 10)].filter((x): x is string => !!x).sort().at(-1);
    return d && d < gen ? d : gen;
  };
  return {
    pages: STATIC_PATHS.map((path) => ({ path, lastmod: gen, priority: path === "/" ? 1 : 0.6 })),
    languages: site.languages.map((l) => ({ path: `/language/${l.slug}`, lastmod: gen, priority: 0.7 })),
    topics: site.topics.map((t) => ({ path: `/topic/${t.topic}`, lastmod: gen, priority: 0.6 })),
    digests: site.snap.digests.map((d) => ({ path: `/${d.kind}/${d.periodKey}`, lastmod: d.publishedAt, priority: 0.5 })),
    repos: site.repos.map((r) => ({
      path: `/repo/${r.owner}/${r.name}`,
      lastmod: lastChange(r),
      priority: r.reason === "ranked" || r.reason === "pinned" ? 0.8 : 0.4,
    })),
  };
}

export function exportRows(site: Site, day: { date: string; rows: { period: string; rank: number; repoId: number; gained: number }[] }): ExportRow[] {
  return day.rows.map((r) => {
    const repo = site.repoById.get(r.repoId);
    return {
      date: day.date,
      list: "trending",
      period: r.period,
      language: "all",
      rank: r.rank,
      repo: repo ? `${repo.owner}/${repo.name}` : `id:${r.repoId}`,
      stars: repo?.stars ?? null,
      gained: r.gained,
    };
  });
}

/** Current all-language + per-language lists as export rows (the "latest" file). */
export function latestRows(site: Site): ExportRow[] {
  const date = (site.snap.rankingsComputedAt ?? site.snap.generatedAt).slice(0, 10);
  const rows: ExportRow[] = [];
  for (const r of site.snap.rankings) {
    for (const i of r.items) {
      rows.push({ date, list: r.listType, period: r.period, language: r.language, rank: i.rank, repo: `${i.owner}/${i.name}`, stars: i.stars, gained: i.gained });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// OG images
// ---------------------------------------------------------------------------

const LOGO = `data:image/png;base64,${readFileSync(join(PUBLIC, "logo.png")).toString("base64")}`;

/** Coarse star count for OG images: exact below 100, "520+" below 1,000, compact above. */
export function ogStars(n: number): string {
  if (n < 100) return String(n);
  if (n < 1000) return `${Math.floor(n / 10) * 10}+`;
  return compactNumber(n);
}

export type OgJob = { out: string; kind: "repo"; props: RepoOgProps } | { out: string; kind: "page"; props: PageOgProps };

async function renderOg(job: OgJob): Promise<Buffer> {
  const el = job.kind === "repo" ? <RepoOg logo={LOGO} p={job.props} /> : <PageOg logo={LOGO} p={job.props} />;
  const res = new ImageResponse(el, { ...OG_SIZE, fonts: ogFonts() });
  return optimizePng(Buffer.from(await res.arrayBuffer()));
}

const pageProps = (eyebrow: string, title: string, lead: string | null): PageOgProps => ({
  eyebrow: ogSafe(eyebrow),
  title: ogSafe(title) || "GitRepos",
  lead: lead ? ogSafeText(lead) : null,
});

/** Shared per-type images. Rendered first; anything not rendered (yet) falls back to one of these. */
export const OG_FALLBACK = { page: "og/page/default.png", repo: "og/page/repo.png" } as const;

export function ogJobs(site: Site): OgJob[] {
  const jobs: OgJob[] = [];
  const page = (key: string, p: PageOgProps) => jobs.push({ out: `og/page/${key}.png`, kind: "page", props: p });
  page("default", pageProps(DEFAULT_OG_COPY.eyebrow, DEFAULT_OG_COPY.headline, DEFAULT_OG_COPY.lead));
  page("repo", pageProps("Repository", "Trending on GitHub", "Star history, trend and similar repositories."));
  const seen = new Set(["default", "repo"]);
  for (const c of Object.values(STATIC_COPY)) {
    if (seen.has(c.ogKey)) continue;
    seen.add(c.ogKey);
    page(c.ogKey, pageProps(c.eyebrow, c.headline, c.lead));
  }
  for (const l of site.languages) {
    const c = languageCopy(l.name, l.slug);
    page(c.ogKey, pageProps(c.eyebrow, c.headline, c.lead));
  }
  for (const t of site.topics) {
    const c = topicCopy(t.topic, t.count);
    page(c.ogKey, pageProps(c.eyebrow, c.headline, c.lead));
  }
  for (const d of site.snap.digests) {
    const c = digestCopy(d.kind, d.periodKey);
    page(c.ogKey, pageProps(c.eyebrow, c.headline, c.lead));
  }
  // site.repos is in page-priority order (pinned, ranked, …), so the cap renders the most important first.
  for (const r of site.repos) {
    jobs.push({
      out: `og/repo/${`${r.owner}__${r.name}`.toLowerCase()}.png`,
      kind: "repo",
      props: {
        owner: ogSafe(r.owner) || "repo",
        name: ogSafe(r.name) || "repo",
        description: ogSafeText(r.description),
        language: r.language ? ogSafe(r.language) || null : null,
        stars: ogStars(r.stars),
        topics: r.topics.map((t) => ogSafe(t)).filter(Boolean).slice(0, 3),
      },
    });
  }
  return jobs;
}

export interface OgOptions {
  /** Max new images rendered per run (the rest use the shared image and render on later runs). */
  maxRenders?: number;
  /** Stop rendering new images after this long. */
  timeBudgetMs?: number;
  /** Per-image timeout. */
  renderTimeoutMs?: number;
  cacheDir?: string;
  render?: (job: OgJob) => Promise<Buffer>;
  log?: (msg: string) => void;
}

const envNum = (k: string, d: number) => (process.env[k] && Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : d);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Pre-generates OG images. NEVER throws: an image that fails, times out or is over this run's
 * render cap / time budget gets a copy of the shared per-type image instead (repo pages ->
 * og/page/repo.png, other pages -> og/page/default.png, last resort the committed
 * lib/og/fallback.png), so every og:image URL exists and the deploy is never blocked.
 * Only successful renders are cached, so skipped/failed ones are retried on the next run.
 */
export async function emitOg(site: Site, opts: OgOptions = {}) {
  const maxRenders = opts.maxRenders ?? envNum("OG_MAX_RENDERS", 400);
  const timeBudgetMs = opts.timeBudgetMs ?? envNum("OG_TIME_BUDGET_S", 180) * 1000;
  const renderTimeoutMs = opts.renderTimeoutMs ?? 15_000;
  const cacheDir = opts.cacheDir ?? OG_CACHE;
  const render = opts.render ?? renderOg;
  const log = opts.log ?? ((m: string) => console.warn(`[emit-static] ${m}`));

  mkdirSync(cacheDir, { recursive: true });
  const used = new Set<string>();
  const started = Date.now();
  const stats = { total: 0, cached: 0, rendered: 0, failed: 0, deferred: 0, dropped: 0, seconds: 0 };
  const failures: string[] = [];

  const place = (src: string, rel: string) => {
    const out = join(outDir, rel);
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(src, out);
  };
  const isShared = (job: OgJob) => job.out === OG_FALLBACK.page || job.out === OG_FALLBACK.repo;
  const fallbackFor = (job: OgJob) => {
    const shared = join(outDir, job.kind === "repo" ? OG_FALLBACK.repo : OG_FALLBACK.page);
    if (!isShared(job) && existsSync(shared)) return shared;
    const def = join(outDir, OG_FALLBACK.page);
    return job.out !== OG_FALLBACK.page && existsSync(def) ? def : OG_STATIC_FALLBACK;
  };

  for (const job of ogJobs(site)) {
    stats.total++;
    try {
      const hash = createHash("sha1").update(JSON.stringify([OG_TEMPLATE_VERSION, job.kind, job.props])).digest("hex").slice(0, 20);
      const cached = join(cacheDir, `${hash}.png`);
      if (existsSync(cached)) {
        used.add(`${hash}.png`);
        stats.cached++;
        place(cached, job.out);
        continue;
      }
      // The two shared images are always attempted; everything else respects the cap and budget.
      if (!isShared(job) && (stats.rendered >= maxRenders || Date.now() - started > timeBudgetMs)) {
        stats.deferred++;
        place(fallbackFor(job), job.out);
        continue;
      }
      try {
        const png = await withTimeout(render(job), renderTimeoutMs);
        writeFileSync(cached, png);
        used.add(`${hash}.png`);
        stats.rendered++;
        place(cached, job.out);
      } catch (e) {
        stats.failed++;
        if (failures.length < 10) failures.push(`${job.out}: ${(e as Error)?.message ?? e}`);
        place(fallbackFor(job), job.out);
      }
    } catch (e) {
      // Even copying failed (disk?). Log and move on; the page still deploys.
      stats.failed++;
      if (failures.length < 10) failures.push(`${job.out}: ${(e as Error)?.message ?? e}`);
    }
  }

  for (const f of readdirSync(cacheDir)) {
    if (!used.has(f)) {
      rmSync(join(cacheDir, f), { force: true });
      stats.dropped++;
    }
  }
  stats.seconds = Math.round((Date.now() - started) / 1000);
  if (stats.failed) log(`${stats.failed} OG image(s) failed and use the shared image:\n  ${failures.join("\n  ")}`);
  if (stats.deferred) log(`${stats.deferred} OG image(s) deferred to later runs (cap ${maxRenders} renders / ${timeBudgetMs / 1000}s); they use the shared image for now.`);
  return stats;
}

// ---------------------------------------------------------------------------
// /latest cover thumbnails
// ---------------------------------------------------------------------------

async function fetchThumb(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { default: sharp } = await import("sharp");
  return sharp(Buffer.from(await res.arrayBuffer()))
    .resize(LATEST_THUMB.width, LATEST_THUMB.height, { fit: "cover" })
    .webp({ quality: 72 })
    .toBuffer();
}

/**
 * Small WebP of each /latest post's cover slide (a slide PNG is ~1 MB; this is ~10 KB). Cached per
 * post + cover URL, so each cover is fetched once. NEVER throws: a cover that can't be fetched has
 * no file, and the page then uses the remote slide image instead.
 */
export async function emitLatestThumbs(site: Site, opts: { cacheDir?: string; fetchThumb?: (url: string) => Promise<Buffer>; log?: (m: string) => void } = {}) {
  const cacheDir = opts.cacheDir ?? THUMB_CACHE;
  const get = opts.fetchThumb ?? fetchThumb;
  const log = opts.log ?? ((m: string) => console.warn(`[emit-static] ${m}`));
  const stats = { total: 0, cached: 0, fetched: 0, failed: 0 };
  const used = new Set<string>();
  try {
    mkdirSync(cacheDir, { recursive: true });
    for (const p of site.snap.latestPosts ?? []) {
      if (!p.coverUrl || !/^[a-z0-9-]+$/.test(p.id)) continue;
      stats.total++;
      const name = `${p.id}-${createHash("sha1").update(p.coverUrl).digest("hex").slice(0, 10)}.webp`;
      const cached = join(cacheDir, name);
      try {
        if (existsSync(cached)) stats.cached++;
        else {
          writeFileSync(cached, await get(p.coverUrl));
          stats.fetched++;
        }
        used.add(name);
        write(latestThumbPath(p.id).slice(1), readFileSync(cached));
      } catch (e) {
        stats.failed++;
        log(`latest thumbnail ${p.id}: ${(e as Error)?.message ?? e} (page uses the remote cover)`);
      }
    }
    for (const f of readdirSync(cacheDir)) if (!used.has(f)) rmSync(join(cacheDir, f), { force: true });
  } catch (e) {
    log(`latest thumbnails skipped: ${(e as Error)?.message ?? e}`);
  }
  return stats;
}

// ---------------------------------------------------------------------------

export async function emitStatic(
  site: Site,
  {
    og = true,
    out = PUBLIC,
    ogOptions,
    thumbs = og,
    thumbOptions,
    adsenseClient = ADSENSE_CLIENT,
  }: {
    og?: boolean;
    out?: string;
    ogOptions?: OgOptions;
    thumbs?: boolean;
    thumbOptions?: Parameters<typeof emitLatestThumbs>[1];
    /** Publisher ID for /ads.txt (default: NEXT_PUBLIC_ADSENSE_CLIENT); none = no ads.txt. */
    adsenseClient?: string;
  } = {},
) {
  outDir = out;
  for (const p of EMITTED) rmSync(join(outDir, p), { recursive: true, force: true });

  // Lists: every ranking list, full length (the client slices for "load more").
  for (const r of site.snap.rankings) {
    write(`lists/${r.listType}-${r.period}-${r.language}.json`, JSON.stringify({ computedAt: r.computedAt, items: r.items }));
  }

  // Search index (built repos only, so every hit has a page).
  const index = buildSearchIndex(
    site.repos,
    site.topics.map((t) => ({ topic: t.topic, count: t.count })),
    site.languages.map((l) => ({ slug: l.slug, name: l.name })),
  );
  write("search-index.json", JSON.stringify(index));

  // Sitemaps
  const { index: smIndex, files } = buildSitemaps(SITE_URL, sitemapGroups(site), site.snap.generatedAt.slice(0, 10));
  write("sitemap.xml", smIndex.xml);
  for (const f of files) write(f.path.slice(1), f.xml);

  // CC0 data
  const latest = latestRows(site);
  const meta = (date: string, generatedAt: string) => ({ date, generatedAt, source: "GitHub API + GH Archive, computed by GitRepos" });
  write("data/latest.json", JSON.stringify(toJsonExport(meta(site.snap.generatedAt.slice(0, 10), site.snap.rankingsComputedAt ?? site.snap.generatedAt), latest)));
  write("data/latest.csv", toCsv(latest));
  for (const day of site.snap.dailyExports) {
    const rows = exportRows(site, day);
    // A finished day's file never changes, so it carries the day, not this build's time.
    write(`data/daily/${day.date}.json`, JSON.stringify(toJsonExport(meta(day.date, `${day.date}T23:59:59Z`), rows)));
    write(`data/daily/${day.date}.csv`, toCsv(rows));
  }

  // Freshness: pages never embed build/rank times (so unchanged pages stay byte-identical);
  // LiveDot reads this at view time, and the gitrepos-cron Worker checks it for staleness.
  write("status.json", JSON.stringify({ site: SITE_URL, rankedAt: site.snap.rankingsComputedAt, builtAt: site.snap.generatedAt, trackingSince: site.snap.trackingSince }));

  // Hidden repos (hashed): the 404 page checks this before linking a repo on GitHub.
  write("hidden.json", JSON.stringify({ h: site.snap.hiddenHashes ?? [] }));

  // AdSense: /ads.txt as soon as a publisher ID is set (needed for review; removed with the ID).
  const ads = adsTxt(adsenseClient);
  if (ads) write("ads.txt", ads);

  // Badges: generic + per ranked (and built) repo.
  write("badge/featured.svg", featuredBadgeSvg());
  let badges = 0;
  for (const r of site.repos) {
    const label = site.placement.get(r.id);
    if (!label) continue;
    write(`badge/${r.owner}/${r.name}.svg`, badgeSvg(label));
    badges++;
  }

  const latestThumbs = thumbs ? await emitLatestThumbs(site, thumbOptions) : null;

  let ogStats: Awaited<ReturnType<typeof emitOg>> | { error: string } | null = null;
  if (og) {
    try {
      ogStats = await emitOg(site, ogOptions);
    } catch (e) {
      // emitOg doesn't throw by design; this is belt and braces. OG images must never block a deploy.
      ogStats = { error: String((e as Error)?.message ?? e) };
      console.warn(`[emit-static] OG generation skipped: ${ogStats.error}`);
    }
  }
  return { lists: site.snap.rankings.length, searchRepos: index.r.length, sitemaps: files.length, exportDays: site.snap.dailyExports.length, badges, latestThumbs, og: ogStats };
}

if (process.argv[1]?.includes("emit-static")) {
  const site = process.argv.includes("--empty") ? buildSite(EMPTY_SNAPSHOT) : getSite();
  emitStatic(site, { og: !process.argv.includes("--no-og") })
    .then((s) => {
      console.log(`[emit-static] ${JSON.stringify(s)}`);
      const o = s.og as { failed?: number; deferred?: number } | null;
      if (process.env.GITHUB_ACTIONS && o && (o.failed || o.deferred)) {
        console.log(`::warning title=OG images::${o.failed ?? 0} failed, ${o.deferred ?? 0} deferred (shared image used; retried next run)`);
      }
      // CI only: treat any OG failure as a test failure so it's caught before a deploy (production never fails on OG).
      if (process.argv.includes("--strict-og") && (!o || o.failed || "error" in (s.og ?? {}))) {
        console.error("[emit-static] --strict-og: OG generation had failures");
        process.exit(1);
      }
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
