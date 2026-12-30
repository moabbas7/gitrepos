/**
 * Extra Instagram posts (workflow extras.yml, dispatched hourly 08:00–20:00 UK by the cron Worker,
 * and 30 min after a live post): follow up what is in Buffer, prepare today's 12:00 promo Story,
 * then check for big AI launches. Each part runs on its own, so one failing never stops the others.
 *
 * Modes (config/story.json, config/launches.json): dry-run builds everything and never creates a
 * Buffer client; live schedules it. Rows are claimed before anything is sent and a create call is
 * never repeated (lib/extras/push.ts).
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANNELS } from "@/lib/channels/config";
import { channelFinder } from "@/lib/channels/push";
import { modesLine, runLaunchChannels } from "@/lib/channels/run";
import { extrasMode, type RunMode } from "@/lib/extras/mode";
import { pushOnce, settleExtra } from "@/lib/extras/push";
import { claimExtra, getExtra, openExtras, reclaimable, updateExtra, type ExtrasMode, type ExtrasRow, type ExtrasTable, type LaunchRow } from "@/lib/extras/store";
import type { Db } from "@/lib/db/types";
import { LAUNCHES, type LaunchesConfig, type Source } from "@/lib/launches/config";
import { LAUNCH_HASHTAGS, launchCaption, launchCopy, launchTitle, validateLaunchCaption, type LaunchCopy } from "@/lib/launches/copy";
import { inCheckHours, judge, launchId, launchKey, launchSlot, rankLaunches, ruleReject, sameLaunch } from "@/lib/launches/detect";
import { articleText, fetchText, readSource, type FeedItem } from "@/lib/launches/feeds";
import { renderLaunch } from "@/lib/launches/slides";
import { priceLabel } from "@/lib/promote/currency";
import reelsJson from "@/config/reels.json";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { SITE_URL } from "@/lib/site";
import { allowedTags } from "@/lib/social/caption";
import { CONTENT_FILTER, SOCIAL } from "@/lib/social/config";
import { ukDay, ukParts, ukToUtc } from "@/lib/social/schedule";
import { pickRepos } from "@/lib/social/select";
import { THEMES, type Theme } from "@/lib/social/themes";
import type { SocialRepo } from "@/lib/social/types";
import { STORY, type StoryConfig } from "@/lib/story/config";
import { renderStory, storyText, storyVariant } from "@/lib/story/slides";
import { recheckReason } from "./social";
import { GitHub } from "./lib/github";
import { runJob, type JobContext, type JobStatus } from "./lib/job-run";
import { requestDeployOnlyRebuild } from "./lib/rebuild";
import { addPostImages, checkoutSocialBranch, loadSlides, publishSocialBranch } from "./lib/social-branch";
import { gainingRows, themeCandidates, type GainingRow } from "./lib/social-data";
import type { GeminiOptions } from "./lib/summary";

const MIN = 60_000;
/** Don't send anything to Buffer this close to its time. */
export const MIN_AHEAD_MS = 10 * MIN;
/** Articles read and judged per check. */
const MAX_JUDGED = 12;

export interface ExtrasDeps {
  db: Db;
  now: () => Date;
  /** Null in dry-run: no client, no calls. */
  buffer: ReelBuffer | null;
  channelId: string;
  /** Stores the images and returns their public URLs. */
  publish: (id: string, pngs: Buffer[]) => string[];
  report: (line: string) => void;
}

/** A live row's outcome in Buffer. Returns the number of problems found. */
export async function settleTable(d: ExtrasDeps, table: ExtrasTable): Promise<number> {
  let bad = 0;
  if (!d.buffer) return 0;
  for (const row of await openExtras(d.db, table, d.now())) {
    const l = row as LaunchRow;
    const want = table === "launch_posts" ? { type: "post" as const, images: (JSON.parse(row.slide_urls) as string[]).length, text: l.caption ?? "" } : { type: "story" as const, images: 1, text: "" };
    try {
      const s = await settleExtra(d.buffer, d.channelId, row, want, d.now());
      const status = s?.status ?? row.status;
      if (s) await updateExtra(d.db, table, row, { status: s.status, buffer_post_id: s.id, note: s.note, ...(s.link !== undefined ? { link: s.link } : {}) }, d.now());
      if (["ERROR", "NEEDS_REVIEW", "CHECK"].includes(status)) bad++;
      d.report(`- \`${row.id}\` ${status}${s?.link ? ` ${s.link}` : ""}${(s?.note ?? row.note) ? `: ${s?.note ?? row.note}` : ""}`);
    } catch (e) {
      bad++;
      d.report(`- \`${row.id}\` could not be read from Buffer: ${(e as Error).message}`);
    }
  }
  return bad;
}

/** Shared last step: dry-run stops here; live makes the one create call and records the result. */
async function send(d: ExtrasDeps, table: ExtrasTable, key: { id: string; mode: ExtrasMode }, post: Parameters<typeof pushOnce>[2]): Promise<{ ok: boolean; status: string; note: string | null }> {
  if (key.mode === "dry-run") {
    await updateExtra(d.db, table, key, { status: "DRY_RUN" }, d.now());
    return { ok: true, status: "DRY_RUN", note: null };
  }
  if (!d.buffer) {
    await updateExtra(d.db, table, key, { status: "FAILED", note: "BUFFER_API_KEY is not set" }, d.now());
    return { ok: false, status: "FAILED", note: "BUFFER_API_KEY is not set" };
  }
  const r = await pushOnce(d.buffer, d.channelId, post, () => updateExtra(d.db, table, key, { status: "IN_FLIGHT" }, d.now()));
  await updateExtra(d.db, table, key, { status: r.status, buffer_post_id: r.id, note: r.note }, d.now());
  return { ok: r.status === "SCHEDULED", status: r.status, note: r.note };
}

// ---------------------------------------------------------------------------
// Story
// ---------------------------------------------------------------------------

export const storySlot = (now: Date, cfg: Pick<StoryConfig, "time">) => {
  const p = ukParts(now);
  const [h, m] = cfg.time.split(":").map(Number);
  return ukToUtc(p.year, p.month, p.day, h, m);
};

export async function runStory(d: ExtrasDeps, cfg: StoryConfig, mode: ExtrasMode): Promise<{ status: string; ok: boolean }> {
  const now = d.now();
  const day = ukDay(now);
  const at = storySlot(now, cfg);
  const key = { id: `story-${day}`, mode };
  const old = await getExtra<ExtrasRow>(d.db, "promo_stories", key.id, mode);
  if (old && !reclaimable(old, now)) {
    d.report(`Today's Story (${mode}): ${old.status}${old.note ? `: ${old.note}` : ""}`);
    return { status: old.status, ok: ["PREPARING", "IN_FLIGHT", "DRY_RUN", "SCHEDULED", "PUBLISHED"].includes(old.status) };
  }
  // A dry run may be built at any time of day; a live one must make its slot.
  if (mode === "live" && at.getTime() - now.getTime() < MIN_AHEAD_MS) {
    d.report(old ? `Today's Story failed: ${old.note}` : `Too late for today's ${cfg.time} Story; the next one is tomorrow.`);
    return { status: old ? "FAILED" : "too late", ok: !old };
  }
  const variant = storyVariant(day);
  if (!(await claimExtra(d.db, "promo_stories", { ...key, date_uk: day, slot_at: at.toISOString(), variant }, now))) return { status: "already claimed", ok: true };
  try {
    const png = await renderStory(storyText(priceLabel("story", "USD"), SOCIAL.handle), variant);
    const urls = d.publish(key.id, [png]);
    await updateExtra(d.db, "promo_stories", key, { slide_urls: JSON.stringify(urls) }, d.now());
    const r = await send(d, "promo_stories", key, { type: "story", text: "", dueAt: at, images: [png], altTexts: [], title: "", name: key.id });
    d.report(`Today's Story (${mode}, design ${variant + 1} of 4) for ${cfg.time} UK: **${r.status}**${r.note ? `: ${r.note}` : ""}\n\n${urls.map((u) => `![Story](${u})`).join("\n")}`);
    return { status: r.status, ok: r.ok };
  } catch (e) {
    // Only reached before the create call (pushOnce never throws after it, except a D1 write).
    const cur = await getExtra<ExtrasRow>(d.db, "promo_stories", key.id, mode);
    if (cur?.status === "PREPARING") await updateExtra(d.db, "promo_stories", key, { status: "FAILED", note: (e as Error).message }, d.now());
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Launches
// ---------------------------------------------------------------------------

interface ItemRow {
  url: string;
  source: string;
  title: string;
  published_at: string;
  company: string;
  product: string;
  kind: string | null;
}

export interface LaunchDeps extends ExtrasDeps {
  fetchImpl?: typeof fetch;
  gemini?: GeminiOptions;
  /** Related repos for a launch (normal safety checks); [] when there are none. */
  related: (company: string, product: string) => Promise<SocialRepo[]>;
  /** Avatars. */
  avatarFetch?: typeof fetch;
}

export interface LaunchCheck {
  result: string;
  ok: boolean;
  /** Source id -> items in the last 24 h, or its error. */
  sources: Record<string, number | string>;
  judged: { title: string; verdict: string; reason: string }[];
  posted: boolean;
}

/** Other posts a launch must stay clear of: carousels, the Story and the reels. */
export const fixedTimes = () => ({ daily: [...new Set([...SOCIAL.daily, STORY.time, ...reelsJson.slots.map((s) => s.time)])], weekly: [SOCIAL.weekly] });

const LIVE_DAY_SQL = "SELECT * FROM launch_posts WHERE mode = ? AND date_uk = ? AND status <> 'FAILED' LIMIT 1";

/** Builds the slides and caption for a launch from its article; null when the facts don't hold up. */
export async function buildLaunch(
  l: { company: string; product: string; title: string; url: string; source: Source; at: Date },
  cfg: LaunchesConfig,
  d: Pick<LaunchDeps, "fetchImpl" | "gemini" | "related" | "avatarFetch">,
): Promise<{ copy: LaunchCopy; caption: string; pngs: Buffer[]; altTexts: string[]; repos: SocialRepo[] } | { error: string }> {
  const text = articleText(await fetchText(l.url, d.fetchImpl));
  const { copy, dropped } = await launchCopy({ company: cfg.companies.find((c) => c.name === l.company)!, product: l.product, title: l.title, text, official: !!l.source.official }, d.gemini);
  if (!copy) return { error: `not enough checked facts (${dropped.slice(0, 2).join("; ") || "source too short"})` };
  const repos = await d.related(l.company, copy.product).catch(() => []);
  const caption = launchCaption(copy, { url: l.url, repos, hashtags: LAUNCH_HASHTAGS, cta: SOCIAL.cta, promo: SOCIAL.promo });
  const errors = validateLaunchCaption(caption, { url: l.url, cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: allowedTags(SOCIAL.hashtags), title: launchTitle(copy) });
  if (errors.length) return { error: `caption broke the guide: ${errors.join("; ")}` };
  const { pngs, altTexts } = await renderLaunch({ copy, at: l.at, sourceLabel: l.source.label, repos, handle: SOCIAL.handle, price: priceLabel("story", "GBP"), site: SITE_URL }, d.avatarFetch);
  return { copy, caption, pngs, altTexts, repos };
}

export async function runLaunches(d: LaunchDeps, cfg: LaunchesConfig, mode: ExtrasMode): Promise<LaunchCheck> {
  const now = d.now();
  const out: LaunchCheck = { result: "", ok: true, sources: {}, judged: [], posted: false };
  const oldest = now.getTime() - cfg.maxAgeHours * 3_600_000;

  // 1. Read every source; one failing doesn't stop the others.
  const fresh: { item: FeedItem; source: Source }[] = [];
  await Promise.all(
    cfg.sources.map(async (source) => {
      try {
        const items = (await readSource(source, now, d.fetchImpl)).filter((i) => i.publishedAt.getTime() > oldest && i.publishedAt.getTime() <= now.getTime() + 5 * MIN);
        out.sources[source.id] = items.length;
        fresh.push(...items.map((item) => ({ item, source })));
      } catch (e) {
        out.sources[source.id] = `error: ${(e as Error).message}`.slice(0, 160);
      }
    }),
  );
  const down = Object.values(out.sources).filter((v) => typeof v === "string").length;
  if (down === cfg.sources.length) return { ...out, ok: false, result: "no source could be read" };

  // 2. Judge new items, official sources first.
  const byId = new Map(cfg.sources.map((s) => [s.id, s]));
  fresh.sort((a, b) => Number(!!b.source.official) - Number(!!a.source.official) || b.item.publishedAt.getTime() - a.item.publishedAt.getTime());
  let judged = 0;
  for (const { item, source } of fresh) {
    if (ruleReject(item, source, cfg.companies)) continue;
    if (await d.db.first("SELECT 1 AS x FROM launch_items WHERE url = ? AND mode = ?", [item.url, mode])) continue;
    if (judged >= MAX_JUDGED) break;
    judged++;
    let v: Awaited<ReturnType<typeof judge>>;
    try {
      v = await judge(item, source, articleText(await fetchText(item.url, d.fetchImpl)), cfg.companies, d.gemini);
    } catch (e) {
      v = { verdict: "retry", reason: `article: ${(e as Error).message}` };
    }
    out.judged.push({ title: item.title, verdict: v.verdict, reason: v.reason });
    if (v.verdict === "retry") continue;
    const l = v.verdict === "launch" ? v : null;
    await d.db.run("INSERT OR IGNORE INTO launch_items (url, mode, source, title, published_at, verdict, reason, company, product, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      item.url,
      mode,
      source.id,
      item.title.slice(0, 300),
      item.publishedAt.toISOString(),
      v.verdict,
      v.reason.slice(0, 300),
      l?.company ?? null,
      l?.product ?? null,
      l?.kind ?? null,
      now.toISOString(),
    ]);
  }

  // 3. Launches that are still fresh and have no post yet, best first.
  const day = ukDay(now);
  const posts = await d.db.all<LaunchRow>("SELECT * FROM launch_posts WHERE mode = ? AND date_uk >= ?", [mode, ukDay(new Date(now.getTime() - 60 * 86_400_000))]);
  const items = await d.db.all<ItemRow>("SELECT url, source, title, published_at, company, product, kind FROM launch_items WHERE mode = ? AND verdict = 'launch' AND published_at > ?", [mode, new Date(oldest).toISOString()]);
  const open = items.filter((i) => byId.has(i.source) && !posts.some((p) => !reclaimable(p, now) && (p.source_url === i.url || sameLaunch(p, i, cfg.companies))));
  const ranked = rankLaunches(open.map((i) => ({ ...i, official: !!byId.get(i.source)!.official, publishedAt: i.published_at })));
  if (!ranked.length) return { ...out, result: "no new launch" };
  const today = await d.db.first<LaunchRow>(LIVE_DAY_SQL, [mode, day]);
  if (today) return { ...out, result: `today already has its launch post (${today.id}); waiting: ${ranked.map((r) => r.product).join(", ")}` };

  // 4. Post the best one that holds up.
  const why: string[] = [];
  for (const c of ranked) {
    const at = launchSlot(d.now(), cfg, fixedTimes());
    if (!at) return { ...out, result: `${c.company} ${c.product}: no free time left today, waits for the morning check` };
    const source = byId.get(c.source)!;
    // A post that failed before anything was sent is retried under its own id.
    const failed = posts.find((p) => p.source_url === c.url || sameLaunch(p, c, cfg.companies));
    const key = { id: failed?.id ?? launchId(at, c.product, cfg.companies), mode };
    let claimed = false;
    try {
      const b = await buildLaunch({ ...c, source, at }, cfg, d);
      if ("error" in b) {
        why.push(`${c.product}: ${b.error}`);
        continue;
      }
      claimed = await claimExtra(
        d.db,
        "launch_posts",
        {
          ...key,
          date_uk: day,
          slot_at: at.toISOString(),
          launch_key: launchKey(c.company, c.product, cfg.companies),
          company: c.company,
          product: c.product,
          title: launchTitle(b.copy),
          source_url: c.url,
          source_label: source.label,
          caption: b.caption,
          repos: JSON.stringify(b.repos.map((r) => ({ id: r.id, fullName: `${r.owner}/${r.name}` }))),
        },
        d.now(),
      );
      if (!claimed) {
        why.push(`${c.product}: already posted`);
        continue;
      }
      const urls = d.publish(key.id, b.pngs);
      await updateExtra(d.db, "launch_posts", key, { slide_urls: JSON.stringify(urls) }, d.now());
      const r = await send(d, "launch_posts", key, { type: "post", text: b.caption, dueAt: at, images: b.pngs, altTexts: b.altTexts, title: launchTitle(b.copy), name: key.id });
      d.report(`**${launchTitle(b.copy)}** (${mode}, ${at.toISOString().slice(0, 16)}Z, copy: ${b.copy.source}): **${r.status}**${r.note ? `: ${r.note}` : ""}\n\nSource: ${c.url}\n\n${urls.map((u, i) => `![Slide ${i + 1}](${u})`).join("\n")}\n\n\`\`\`\n${b.caption}\n\`\`\``);
      return { ...out, ok: r.ok, posted: r.status === "SCHEDULED", result: `${key.id}: ${r.status}${r.note ? ` (${r.note})` : ""}` };
    } catch (e) {
      if (claimed) {
        const cur = await getExtra<LaunchRow>(d.db, "launch_posts", key.id, mode);
        if (cur?.status === "PREPARING") await updateExtra(d.db, "launch_posts", key, { status: "FAILED", note: (e as Error).message }, d.now());
        throw e;
      }
      why.push(`${c.product}: ${(e as Error).message}`);
    }
  }
  return { ...out, result: `no post: ${why.join("; ")}`.slice(0, 400) };
}

/** Established, gaining repos that name the product, topped up with ones that name the company. */
export function relatedTheme(company: string, phrases: string[], exclude: string[]): Theme {
  return { id: "launch", label: company, about: "", topics: [], phrases, exclude, only: null, minStars: 1000, maxStars: Infinity, minAgeDays: 90, hooks: [], money: false, disclaimer: null };
}

export function relatedRepos(db: Db, gh: GitHub | null, now: () => Date) {
  let rows: Promise<GainingRow[]> | null = null;
  const memo = new Map<number, number>();
  const exclude = [...new Set(THEMES.flatMap((t) => (["chatgpt-meta", "hacking"].includes(t.id) ? t.exclude : [])))];
  return async (company: string, product: string): Promise<SocialRepo[]> => {
    rows ??= gainingRows(db);
    const out: SocialRepo[] = [];
    const aliases = LAUNCHES.companies.find((c) => c.name === company)?.aliases ?? [company];
    for (const phrases of [[product], aliases]) {
      if (out.length >= 3) break;
      const set = await themeCandidates(await rows, relatedTheme(company, phrases, exclude), {}, {}, gh, now(), { pool: 12, exclude: new Set(out.map((r) => r.id)), memo });
      const sel = pickRepos(set.candidates, { min: 1, max: 3 - out.length, exclude: new Set(out.map((r) => r.id)), contentFilter: CONTENT_FILTER });
      out.push(...sel.picked);
    }
    return out;
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function summary(lines: string[]) {
  const md = lines.join("\n");
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n\n`);
}

/** Images go to the extras branch in CI (one commit per part), to .data/extras-out locally. */
function publisher(now: () => Date) {
  const ci = process.env.SOCIAL_PUSH === "1";
  return (id: string, pngs: Buffer[]): string[] => {
    if (ci) {
      checkoutSocialBranch();
      const urls = addPostImages(id, pngs, now());
      publishSocialBranch(`extras: ${id}`);
      return urls;
    }
    const dir = join(process.cwd(), ".data/extras-out", id);
    mkdirSync(dir, { recursive: true });
    return pngs.map((p, i) => {
      const f = join(dir, `${String(i + 1).padStart(2, "0")}.png`);
      writeFileSync(f, p);
      return `file://${f}`;
    });
  };
}

async function cli() {
  const forced = process.env.EXTRAS_DRY_RUN === "1";
  const now = () => (process.env.EXTRAS_NOW ? new Date(process.env.EXTRAS_NOW) : new Date());
  const channelId = SOCIAL.channels.find((c) => c.service === "instagram")?.id ?? "";
  const key = process.env.BUFFER_API_KEY || "";
  const publish = publisher(now);
  const results: JobStatus[] = [];

  const part = async (name: string, heading: string, run: RunMode, fn: (ctx: JobContext, d: ExtrasDeps) => Promise<boolean>) => {
    const lines = [`### ${heading}`, ""];
    const r = await runJob(name, async (ctx) => {
      ctx.meta.extrasMode = run.mode;
      try {
        if (!channelId) throw new Error("config/social.json has no instagram channel");
        const buffer = run.sends && key ? new ReelBuffer({ apiKey: key }) : null;
        if (!(await fn(ctx, { db: ctx.db, now, buffer, channelId, publish, report: (l) => lines.push(l) }))) ctx.setStatus("partial");
      } catch (e) {
        lines.push(`**Error:** ${(e as Error).message}`);
        throw e;
      } finally {
        summary(lines);
      }
    });
    results.push(r.status);
  };

  const story = extrasMode(STORY.mode, forced);
  const launches = extrasMode(LAUNCHES.mode, forced);
  await part("extras:story", "Promo Story", story, async (ctx, d) => {
    const bad = await settleTable(d, "promo_stories");
    const r = await runStory(d, STORY, story.mode);
    ctx.meta.result = r.status;
    return r.ok && bad === 0;
  });
  await part("extras:launches", "Launch posts", launches, async (ctx, d) => {
    const bad = await settleTable(d, "launch_posts");
    if (!inCheckHours(now())) {
      ctx.meta.result = "outside 08:00–20:59 UK, no check";
      d.report("Outside 08:00–20:59 UK: no launch check.");
      return bad === 0;
    }
    const gh = new GitHub({ log: ctx.log });
    const c = await runLaunches({ ...d, related: relatedRepos(ctx.db, gh, now) }, LAUNCHES, launches.mode);
    Object.assign(ctx.meta, { checked: now().toISOString(), result: c.result, sources: c.sources, judged: c.judged.slice(0, 10) });
    d.report([`Mode ${launches.mode}. ${c.result}`, "", ...Object.entries(c.sources).map(([k, v]) => `- ${k}: ${typeof v === "number" ? `${v} in the last 24 h` : v}`), ...c.judged.map((j) => `- judged **${j.verdict}**: ${j.title} (${j.reason})`)].join("\n"));
    if (c.posted && process.env.SOCIAL_REBUILD === "1" && process.env.GITHUB_REPOSITORY && process.env.DATA_PUSH_TOKEN) {
      const rb = await requestDeployOnlyRebuild({ repo: process.env.GITHUB_REPOSITORY, token: process.env.DATA_PUSH_TOKEN, ref: process.env.GITHUB_REF_NAME || "main" });
      d.report(`\nSite rebuild for /latest: ${rb.action} (${rb.reason}).`);
    }
    return c.ok && bad === 0;
  });
  // TikTok gets launch posts too (never the Story), apart from Instagram's.
  if (launches.sends) {
    await part("extras:channels", "Launch posts: TikTok", launches, async (ctx, d) => {
      const gh = new GitHub({ log: ctx.log });
      d.report(`Modes: ${modesLine({ cfg: CHANNELS })}.`);
      const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      return (await runLaunchChannels({ db: d.db, now, sleep, buffer: d.buffer, cfg: CHANNELS, find: channelFinder(d.buffer, CHANNELS, channelId), report: d.report }, loadSlides, (repos) => recheckReason(ctx.db, { hist: {}, cache: {} }, gh, repos, now()))) === 0;
    });
  }
  process.exitCode = results.some((s) => s === "failed" || s === "partial") ? 1 : 0;
}

if (process.argv[1]?.endsWith("extras.ts")) void cli();
