/**
 * Renders sample carousels from REAL data for design review (Phase 1). Nothing is posted or
 * written to D1. Output: .data/social-samples/<id>/ (gitignored): slides, caption.txt,
 * selection.json and a contact sheet.
 *
 *   npx tsx scripts/social-sample.ts
 *
 * Data, read-only:
 *  - repos, rankings and the blocklist from the remote D1 via `wrangler d1 execute --remote`
 *    (wrangler must be logged in);
 *  - star history from the data branch (`git fetch origin data` first);
 *  - live spam verdicts computed with the real spam guard (jobs/lib/spam.ts) and the local
 *    `gh` token, because the stored verdicts are missing (see the spam-guard fix in Phase 2);
 *  - Gemini copy if GEMINI_API_KEY is set, otherwise the template.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { GitHub } from "@/jobs/lib/github";
import { verdictFromSignals } from "@/jobs/lib/spam";
import { seriesGains, starsAt, type StarHistory } from "@/jobs/lib/star-history";
import { priceLabel } from "@/lib/promote/currency";
import { SITE_URL } from "@/lib/site";
import { VISIBLE_REPO_SQL } from "@/lib/site-data/hidden";
import { allowedTags, buildCaption, pickHashtags, validateCaption } from "@/lib/social/caption";
import { CONTENT_FILTER, SOCIAL } from "@/lib/social/config";
import { generateCopy } from "@/lib/social/copy";
import { loadAssets, renderCarousel } from "@/lib/social/render";
import { dailyEyebrow, ukToUtc, weekStartUk, weeklyEyebrow } from "@/lib/social/schedule";
import { pickRepos, type Candidate } from "@/lib/social/select";
import type { PostKind } from "@/lib/social/types";

const OUT = ".data/social-samples";
const DAY_S = 86400;

function d1<T>(sql: string): T[] {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "gitrepos", "--remote", "--json", "--command", sql], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return (JSON.parse(out) as { results: T[] }[])[0].results;
}

interface Row {
  id: number;
  owner: string;
  name: string;
  description: string | null;
  summary: string | null;
  summary_source: "ai" | "template" | null;
  language: string | null;
  topics: string;
  stars: number;
  avatar_url: string | null;
  created_at: string | null;
  is_archived: number;
  is_fork: number;
  is_empty: number;
  allowed: number;
}

function rowsFor(ids: number[]): Map<number, Row> {
  if (!ids.length) return new Map();
  const rows = d1<Row>(
    `SELECT id, owner, name, description, summary, summary_source, language, topics, stars, avatar_url, created_at,
            is_archived, is_fork, is_empty,
            EXISTS (SELECT 1 FROM repo_blocklist b WHERE b.action = 'allow' AND (b.full_name = repos.full_name OR b.repo_id = repos.id)) AS allowed
       FROM repos WHERE id IN (${ids.map((i) => Math.trunc(i)).join(",")}) AND ${VISIBLE_REPO_SQL}`,
  );
  return new Map(rows.map((r) => [r.id, r]));
}

function loadHistory(): StarHistory {
  execFileSync("git", ["fetch", "-q", "origin", "data"]);
  const buf = execFileSync("git", ["show", "origin/data:meta/stars.json.gz"], { maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(gunzipSync(buf).toString("utf8")) as StarHistory;
}

async function spamVerdicts(gh: GitHub, rows: Row[], now: Date): Promise<Map<number, number>> {
  const sig = await gh.spamSignals(rows.map((r) => ({ id: r.id, fullName: `${r.owner}/${r.name}` })));
  const out = new Map<number, number>();
  for (const [id, s] of sig) {
    const score = verdictFromSignals(s, now).score;
    if (typeof score === "number") out.set(id, score);
  }
  return out;
}

function toCandidate(r: Row, gained: number, spark: number[], score: number | undefined): Candidate {
  let topics: string[] = [];
  try {
    topics = JSON.parse(r.topics) as string[];
  } catch {
    /* keep [] */
  }
  return {
    id: r.id,
    owner: r.owner,
    name: r.name,
    description: r.description,
    summary: r.summary,
    summarySource: r.summary_source,
    language: r.language,
    topics,
    stars: r.stars,
    gained,
    spark,
    avatarUrl: r.avatar_url,
    createdAt: r.created_at,
    isArchived: !!r.is_archived,
    isFork: !!r.is_fork,
    isEmpty: !!r.is_empty,
    hidden: false, // VISIBLE_REPO_SQL already dropped hidden repos
    allowed: !!r.allowed,
    spamScore: score ?? null,
    spamFresh: score !== undefined,
  };
}

async function contactSheet(pngs: Buffer[], file: string) {
  const { default: sharp } = await import("sharp");
  const W = 324;
  const H = 405;
  const gap = 16;
  const thumbs = await Promise.all(pngs.map((p) => sharp(p).resize(W, H).png().toBuffer()));
  const width = thumbs.length * W + (thumbs.length + 1) * gap;
  await sharp({ create: { width, height: H + gap * 2, channels: 3, background: "#16161c" } })
    .composite(thumbs.map((t, i) => ({ input: t, left: gap + i * (W + gap), top: gap })))
    .png()
    .toFile(file);
}

async function writePost(id: string, kind: PostKind, slotAt: Date, eyebrow: string, sub: string, picked: Candidate[], skipped: unknown, now: Date) {
  const dir = join(OUT, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const copy = await generateCopy(picked, kind, { seed: id, now, moneyWords: SOCIAL.moneyWords });
  const tags = pickHashtags(picked, SOCIAL.hashtags);
  const caption = buildCaption(copy, tags, SOCIAL.cta, SOCIAL.promo);
  const errors = validateCaption(caption, { cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: allowedTags(SOCIAL.hashtags), repoNames: picked.map((r) => r.name) });
  const assets = await loadAssets(picked);
  const pngs = await renderCarousel(
    { kind, eyebrow, sub, repos: picked, copy, handle: SOCIAL.handle, price: priceLabel("story", "GBP"), site: SITE_URL },
    assets,
  );
  pngs.forEach((p, i) => writeFileSync(join(dir, `${String(i + 1).padStart(2, "0")}.png`), p));
  writeFileSync(join(dir, "caption.txt"), `${caption}\n`);
  writeFileSync(
    join(dir, "selection.json"),
    JSON.stringify(
      {
        id,
        kind,
        slotAt: slotAt.toISOString(),
        copySource: copy.source,
        fallbackReason: copy.fallbackReason ?? null,
        captionErrors: errors,
        picked: picked.map((r) => ({ repo: `${r.owner}/${r.name}`, gained: r.gained, stars: r.stars, spamScore: r.spamScore, spark: r.spark })),
        skipped,
      },
      null,
      2,
    ),
  );
  await contactSheet(pngs, join(dir, "contact-sheet.png"));
  console.log(`${id}: ${pngs.length} slides, copy=${copy.source}${copy.fallbackReason ? ` (${copy.fallbackReason})` : ""}, caption errors=${errors.length}`);
  for (const e of errors) console.log(`  ! ${e}`);
}

async function main() {
  const now = new Date();
  const gh = new GitHub({ token: process.env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim() });
  const hist = loadHistory();

  // ---- Dailies: current Today list (topped up from Week), morning then evening ----
  const lists = d1<{ period: string; payload: string }>(
    "SELECT period, payload FROM rankings WHERE list_type = 'trending' AND language = 'all' AND period IN ('today', 'week')",
  );
  const order = ["today", "week"].flatMap((p) => (JSON.parse(lists.find((l) => l.period === p)?.payload ?? "[]") as { id: number }[]).map((i) => i.id));
  const dailyIds = [...new Set(order)].slice(0, 60);
  const dRows = rowsFor(dailyIds);
  const dOrdered = dailyIds.map((id) => dRows.get(id)).filter((r): r is Row => !!r);
  const dScores = await spamVerdicts(gh, dOrdered, now);
  const dCands = dOrdered.map((r) => {
    const g = hist[r.id] ? seriesGains(hist[r.id], now, r.created_at) : null;
    return toCandidate(r, g?.gains.today ?? 0, g?.spark ?? [], dScores.get(r.id));
  });

  const am = ukToUtc(2026, 12, 14, 6, 21);
  const pm = ukToUtc(2026, 12, 14, 20, 27);
  const opts = { min: SOCIAL.repos.daily, max: SOCIAL.repos.daily, contentFilter: CONTENT_FILTER };
  const morning = pickRepos(dCands, { ...opts, exclude: new Set() });
  const evening = pickRepos(dCands, { ...opts, exclude: new Set(morning.picked.map((r) => r.id)) });
  const dailySub = (n: number) => `The ${n} repos gaining the most GitHub stars in the last 24 hours.`;
  await writePost("daily-2026-12-14-0621", "daily", am, dailyEyebrow(am), dailySub(morning.picked.length), morning.picked, morning.skipped, now);
  await writePost("daily-2026-12-14-2027", "daily", pm, dailyEyebrow(pm), dailySub(evening.picked.length), evening.picked, evening.skipped, now);

  // ---- Weekly recap: Fri 11 Dec 10:41 UK, generated at 07:41; window Sat 5 Dec 00:00 → then ----
  const slot = ukToUtc(2026, 12, 11, 10, 41);
  const genAt = new Date(slot.getTime() - 3 * 3600_000);
  const start = weekStartUk(slot);
  const s0 = start.getTime() / 1000;
  const s1 = genAt.getTime() / 1000;
  const weekGains = Object.entries(hist)
    .map(([id, pts]) => {
      const a = starsAt(pts, s0);
      const b = starsAt(pts, s1);
      return { id: Number(id), gained: a !== null && b !== null ? Math.max(0, Math.round(b - a)) : 0, pts };
    })
    .sort((x, y) => y.gained - x.gained)
    .slice(0, 60);
  const wRows = rowsFor(weekGains.map((w) => w.id));
  const wOrdered = weekGains.filter((w) => wRows.has(w.id));
  const wScores = await spamVerdicts(gh, wOrdered.map((w) => wRows.get(w.id)!), now);
  const wCands = wOrdered.map((w) => {
    const r = wRows.get(w.id)!;
    // Cumulative stars gained since Saturday 00:00, every 12 h, ending at generation time.
    const base = starsAt(w.pts, s0, r.created_at) ?? 0;
    const spark: number[] = [];
    for (let t = s0; t < s1; t += DAY_S / 2) spark.push(Math.max(0, Math.round((starsAt(w.pts, t, r.created_at) ?? base) - base)));
    spark.push(w.gained);
    return toCandidate(r, w.gained, spark, wScores.get(w.id));
  });
  const weekly = pickRepos(wCands, { min: SOCIAL.repos.weekly, max: SOCIAL.repos.weekly, contentFilter: CONTENT_FILTER, exclude: new Set() });
  await writePost(
    "weekly-2026-12-11",
    "weekly",
    slot,
    weeklyEyebrow(slot, weekly.picked.length),
    "Ranked by stars gained from Saturday 00:00 to Friday morning, UK time.",
    weekly.picked,
    weekly.skipped,
    genAt,
  );
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
