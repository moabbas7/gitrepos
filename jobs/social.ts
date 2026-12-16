/**
 * Automated carousels for @gitrepos.si (brand/content-guide.md). Run by the `social` workflow,
 * which the gitrepos-cron Worker dispatches about 3 h and 1.5 h before each post slot.
 *
 *   npx tsx jobs/social.ts run [--dry-run]     generate due posts, push them to Buffer, re-check queued ones
 *   npx tsx jobs/social.ts draft [--keep]      draft test: upload the newest post's slides as a Buffer draft,
 *                                              read it back, delete it (unless --keep); nothing stored
 *   npx tsx jobs/social.ts skip <post-id> --reason "…"   remove a post from Buffer and our queue
 *
 * Each phase writes its own job_runs row (social:generate, social:push, social:skip) with what it
 * did in `meta`. A failing slot is skipped cleanly: nothing broken is ever pushed.
 *
 * Generation (slots within the next 3 h 15 min that have no post yet):
 *   select repos (lib/social/select.ts) → copy (Gemini, template fallback) → validate caption and
 *   slide copy → render → publish slides on the `social` branch → store as `generated`.
 * Push (generated posts within the window, at least 10 min ahead):
 *   re-check every repo against the blocklist, spam guard and content filter → check the slide URLs
 *   serve PNGs → upload them to Buffer → createPost on every configured Buffer channel → read each
 *   post back (scheduled, automatic, at the slot, every slide) → `pushed`. Any error or mismatch
 *   deletes what was created. Pushed posts are re-checked on every run and deleted from Buffer if
 *   a repo turned hidden.
 * After the slot (the Worker dispatches a check run 30 min after each post): read each pushed post
 *   from Buffer. Sent → `published` (with its Instagram link); Buffer error, or not sent 30 min
 *   after its slot → `missed` with the reason. Live reels get the same check (reels_journal).
 * Exit code 1 whenever a slot failed, was missed, or couldn't be checked, so the run turns red.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Db } from "@/lib/db/types";
import { priceLabel } from "@/lib/promote/currency";
import { SITE_URL } from "@/lib/site";
import { readFileSync } from "node:fs";
import { parseReelsConfig } from "@/lib/reels/config";
import { reelsPublicationCheck } from "@/lib/reels/run";
import { BufferClient, postOutcome, pushToChannels, type Channel } from "@/lib/social/buffer";
import { allowedTags, buildCaption, pickHashtags, validateCaption, validateSlideCopy } from "@/lib/social/caption";
import { CONTENT_FILTER, SOCIAL } from "@/lib/social/config";
import { generateCopy, moneyAngleAllowed, plainHeadline, templateCopy } from "@/lib/social/copy";
import { loadAssets, renderCarousel } from "@/lib/social/render";
import { dailyEyebrow, slotFromId, slotsBetween, ukDay, weekStartUk, weeklyEyebrow, type Slot } from "@/lib/social/schedule";
import { excludedIds, ineligibleReason, pickRepos } from "@/lib/social/select";
import { getPost, insertPost, postedHistory, postsBetween, updatePost, type PostRow } from "@/lib/social/store";
import type { PostCopy } from "@/lib/social/types";
import { checkoutDataBranch, DataStore } from "./lib/data-store";
import { loadMeta, loadStars, META_FILE, STARS_FILE } from "./lib/files";
import { GitHub } from "./lib/github";
import { main, runJob, type JobContext } from "./lib/job-run";
import { requestDeployOnlyRebuild } from "./lib/rebuild";
import { addPostImages, checkoutSocialBranch, downloadSlides, publishSocialBranch, waitForUrls } from "./lib/social-branch";
import { dailyCandidates, spamScores, toCandidate, visibleRows, weeklyCandidates } from "./lib/social-data";
import type { MetaCache } from "./lib/types";
import type { StarHistory } from "./lib/star-history";

const MIN = 60_000;
/** Candidate pools tried in turn until enough safe repos are found (Today then Week for dailies). */
const POOLS = { daily: [25, 50, 80], weekly: [30, 55, 80] } as const;
/** Generate and push posts whose slot is within this lead time (cron dispatches at T−3h and T−1.5h). */
export const LEAD_MS = 195 * MIN;
/** Don't generate a post this close to its slot (it couldn't be checked and pushed in time). */
export const MIN_GENERATE_AHEAD_MS = 20 * MIN;
/** Don't push (or keep re-checking) a post this close to its slot. */
export const MIN_PUSH_AHEAD_MS = 10 * MIN;
/** Read a pushed post's outcome from Buffer this long after its slot. */
export const OUTCOME_CHECK_AFTER_MS = 15 * MIN;
/** Still scheduled in Buffer this long after its slot: it didn't go out (missed). */
export const NOT_SENT_AFTER_MS = 30 * MIN;
/** Still "sending" this long after its slot: give up on it (missed). */
export const SENDING_GIVE_UP_MS = 120 * MIN;

const env = {
  bufferKey: process.env.BUFFER_API_KEY || "",
  /** CI sets SOCIAL_PUSH=1: publish slide images to the social branch. */
  publishImages: process.env.SOCIAL_PUSH === "1",
  /** CI sets SOCIAL_REBUILD=1: start a deploy-only site rebuild after generating (for /latest). */
  rebuild: process.env.SOCIAL_REBUILD === "1",
};

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

interface Data {
  hist: StarHistory;
  cache: MetaCache;
}

/** Star history + metadata cache: the data branch (CI worktree, or origin/data locally). */
function loadData(): Data {
  if (process.env.GITHUB_ACTIONS) checkoutDataBranch();
  const store = new DataStore();
  if (store.exists(STARS_FILE)) return { hist: loadStars(store), cache: loadMeta(store) };
  const show = (f: string) => {
    try {
      return JSON.parse(gunzipSync(execFileSync("git", ["show", `origin/data:${f}`], { maxBuffer: 512 * 1024 * 1024 })).toString("utf8"));
    } catch {
      return {};
    }
  };
  try {
    execFileSync("git", ["fetch", "-q", "origin", "data"]);
  } catch {
    /* offline: use whatever origin/data we have */
  }
  return { hist: show(STARS_FILE), cache: show(META_FILE) };
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

function summary(md: string) {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

const coverSub = (slot: Slot, n: number) =>
  slot.kind === "weekly" ? "Ranked by stars gained from Saturday 00:00 to Friday morning, UK time." : `The ${n} repos gaining the most GitHub stars in the last 24 hours.`;

export interface Generated {
  copy: PostCopy;
  caption: string;
  pngs: Buffer[];
  altTexts: string[];
}

/**
 * Copy → caption → validation → render for one post. Gemini copy that fails validation falls back
 * to the template; a template that fails too is a bug and throws (the slot then fails cleanly).
 */
export async function buildPost(slot: Slot, repos: Parameters<typeof generateCopy>[0], now: Date, gemini = true): Promise<Generated> {
  const n = repos.length;
  const moneyOk = moneyAngleAllowed(repos, SOCIAL.moneyWords);
  const tags = pickHashtags(repos, SOCIAL.hashtags);
  const check = (copy: PostCopy) => {
    const caption = buildCaption(copy, tags, SOCIAL.cta, SOCIAL.promo);
    const errors = [
      ...validateCaption(caption, { cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: allowedTags(SOCIAL.hashtags), repoNames: repos.map((r) => r.name) }),
      ...validateSlideCopy(copy, n, { moneyOk, kind: slot.kind }),
    ];
    return { caption, errors };
  };
  let copy = gemini
    ? await generateCopy(repos, slot.kind, { seed: slot.id, now, moneyWords: SOCIAL.moneyWords })
    : templateCopy(repos, slot.kind, slot.id, now, "gemini disabled");
  let { caption, errors } = check(copy);
  if (errors.length && copy.source === "ai") {
    copy = templateCopy(repos, slot.kind, slot.id, now, `ai caption broke the guide: ${errors.slice(0, 2).join("; ")}`);
    ({ caption, errors } = check(copy));
  }
  if (errors.length) throw new Error(`caption/slide copy breaks the content guide: ${errors.join("; ")}`);
  const eyebrow = slot.kind === "weekly" ? weeklyEyebrow(slot.at, n) : dailyEyebrow(slot.at);
  const assets = await loadAssets(repos);
  const pngs = await renderCarousel(
    { kind: slot.kind, eyebrow, sub: coverSub(slot, n), repos, copy, handle: SOCIAL.handle, price: priceLabel("story", "GBP"), site: SITE_URL },
    assets,
  );
  if (pngs.length !== n + 2) throw new Error(`rendered ${pngs.length} slides, expected ${n + 2}`);
  const altTexts = [
    `Cover: ${plainHeadline(copy.headline)}`,
    ...repos.map((r, i) => `#${i + 1} ${r.owner}/${r.name}: ${copy.repos[i].line}`),
    `${SOCIAL.cta} Full list at ${SITE_URL.replace(/^https?:\/\//, "")}`,
  ];
  return { copy, caption, pngs, altTexts };
}

async function generate(ctx: JobContext, data: Data, now: Date, opts: { dryRun: boolean }) {
  const db = ctx.db;
  const gh = new GitHub({ log: ctx.log });
  const slots = slotsBetween(new Date(now.getTime() + MIN_GENERATE_AHEAD_MS), new Date(now.getTime() + LEAD_MS), SOCIAL);
  const actions: Record<string, unknown>[] = [];
  const toPublish: { id: string; pngs: Buffer[] }[] = [];
  if (env.publishImages && !opts.dryRun) checkoutSocialBranch();

  for (const slot of slots) {
    const existing = await getPost(db, slot.id);
    if (existing && !(existing.status === "failed" && existing.slideUrls.length === 0)) {
      actions.push({ slot: slot.id, action: "exists", status: existing.status });
      continue;
    }
    try {
      const history = await postedHistory(db, slot.at, SOCIAL.repeatDays, ukDay);
      const exclude = excludedIds(history, slot, SOCIAL.repeatDays);
      const n = SOCIAL.repos[slot.kind];
      // Score only as deep as needed: most slots fill from the top 25 (live spam checks share
      // GH_PAT's rate limit with the hourly run).
      const memo = new Map<number, number>();
      let set!: Awaited<ReturnType<typeof dailyCandidates>>;
      let sel!: ReturnType<typeof pickRepos>;
      for (const pool of POOLS[slot.kind]) {
        set =
          slot.kind === "weekly"
            ? await weeklyCandidates(db, data.hist, data.cache, gh, weekStartUk(slot.at), now, pool, memo)
            : await dailyCandidates(db, data.hist, data.cache, gh, now, pool, memo);
        sel = pickRepos(set.candidates, { min: n, max: n, exclude, contentFilter: CONTENT_FILTER });
        if (!sel.short) break;
      }
      const meta = { skipped: sel.skipped.slice(0, 40), spamLive: set.spamLive, spamErrors: set.spamErrors.slice(0, 3) };
      if (existing) await db.run("DELETE FROM social_posts WHERE id = ? AND status = 'failed'", [slot.id]);
      if (sel.short) {
        const safe = set.candidates.filter((c) => !exclude.has(c.id) && !ineligibleReason(c, CONTENT_FILTER)).length;
        const msg = `only ${safe} of ${set.candidates.length} candidates are safe to post (need ${n}); slot skipped`;
        if (!opts.dryRun) await insertPost(db, { id: slot.id, kind: slot.kind, slotAt: slot.at, status: "skipped", error: msg, meta }, now);
        actions.push({ slot: slot.id, action: "skipped", reason: msg });
        continue;
      }
      const g = await buildPost(slot, sel.picked, now);
      let slideUrls: string[];
      if (env.publishImages && !opts.dryRun) {
        slideUrls = addPostImages(slot.id, g.pngs, now);
        toPublish.push({ id: slot.id, pngs: g.pngs });
      } else {
        const dir = join(".data/social-out", slot.id);
        mkdirSync(dir, { recursive: true });
        g.pngs.forEach((p, i) => writeFileSync(join(dir, `${String(i + 1).padStart(2, "0")}.png`), p));
        writeFileSync(join(dir, "caption.txt"), `${g.caption}\n`);
        slideUrls = g.pngs.map((_, i) => `file://${process.cwd()}/${dir}/${String(i + 1).padStart(2, "0")}.png`);
      }
      const row = {
        id: slot.id,
        kind: slot.kind,
        slotAt: slot.at,
        status: "generated" as const,
        repos: sel.picked.map((r) => ({ id: r.id, fullName: `${r.owner}/${r.name}` })),
        caption: g.caption,
        copySource: g.copy.source,
        slideUrls,
        meta: { ...meta, fallbackReason: g.copy.fallbackReason ?? null, headline: g.copy.headline, altTexts: g.altTexts, title: g.copy.hook },
      };
      if (!opts.dryRun) await insertPost(db, row, now);
      actions.push({ slot: slot.id, action: opts.dryRun ? "would generate" : "generated", repos: row.repos.map((r) => r.fullName), copy: g.copy.source, fallback: g.copy.fallbackReason });
    } catch (e) {
      const msg = (e as Error).message;
      ctx.log(`generation failed for ${slot.id}: ${msg}`);
      if (!opts.dryRun && !existing) await insertPost(db, { id: slot.id, kind: slot.kind, slotAt: slot.at, status: "failed", error: msg }, now);
      actions.push({ slot: slot.id, action: "failed", error: msg.slice(0, 300) });
      ctx.setStatus("partial");
    }
  }

  // One commit for all of this run's images.
  let published = 0;
  if (toPublish.length) {
    try {
      publishSocialBranch(`social ${now.toISOString().slice(0, 16)}Z: ${toPublish.map((p) => p.id).join(", ")}`);
      published = toPublish.length;
    } catch (e) {
      // Images didn't go out: those posts can't be pushed. Mark them failed (regenerated next run).
      for (const p of toPublish) await updatePost(db, p.id, { status: "failed", error: `social branch push failed: ${(e as Error).message}` }, { expect: ["generated"] });
      await db.run(`UPDATE social_posts SET slide_urls = '[]' WHERE id IN (${toPublish.map(() => "?").join(", ")})`, toPublish.map((p) => p.id));
      ctx.setStatus("partial");
      actions.push({ action: "images-failed", error: (e as Error).message.slice(0, 300) });
    }
  }
  // New post(s) stored with live images: rebuild the site now so they're on /latest well before
  // their slot (jobs/lib/rebuild.ts never starts a second rebuild and never throws).
  if (published && env.rebuild && !opts.dryRun) {
    const repo = process.env.GITHUB_REPOSITORY;
    const token = process.env.DATA_PUSH_TOKEN;
    const r =
      repo && token
        ? await requestDeployOnlyRebuild({ repo, token, ref: process.env.GITHUB_REF_NAME || "main" })
        : { action: "failed" as const, reason: "GITHUB_REPOSITORY or DATA_PUSH_TOKEN is not set" };
    ctx.log(`site rebuild: ${r.action} (${r.reason})`);
    ctx.meta.rebuild = r;
    actions.push({ action: `site rebuild ${r.action}`, reason: r.reason });
  }

  ctx.meta.slots = slots.map((s) => s.id);
  ctx.meta.actions = actions;
  if (!slots.length) ctx.setStatus("skipped");
  summary(
    [`### Carousels: generate`, ``, slots.length ? "" : "No slot within the next 3 h 15 min.", ...actions.map((a) => `- \`${a.slot ?? "-"}\` ${a.action}${a.reason ? `: ${a.reason}` : ""}${a.error ? `: ${a.error}` : ""}${a.repos ? ` (${(a.repos as string[]).join(", ")}; copy ${a.copy})` : ""}`)].join("\n"),
  );
}

// ---------------------------------------------------------------------------
// Push / re-check
// ---------------------------------------------------------------------------

/** Why a post's repos may no longer be posted (hidden, spam, content filter), or null. */
export async function recheckReason(db: Db, data: Data, gh: GitHub | null, repos: PostRow["repos"], now: Date): Promise<string | null> {
  const ids = repos.map((r) => r.id);
  const rows = await visibleRows(db, ids);
  const gone = repos.filter((r) => !rows.has(r.id));
  if (gone.length) return `hidden since generation: ${gone.map((r) => r.fullName).join(", ")}`;
  const { scores } = await spamScores(ids, rows, data.cache, gh, now);
  for (const r of repos) {
    const why = ineligibleReason(toCandidate(rows.get(r.id)!, 0, [], scores.get(r.id)), CONTENT_FILTER);
    if (why) return `${r.fullName}: ${why}`;
  }
  return null;
}

async function push(ctx: JobContext, data: Data, now: Date, opts: { dryRun: boolean }) {
  const db = ctx.db;
  const gh = new GitHub({ log: ctx.log });
  const actions: Record<string, unknown>[] = [];
  const client = env.bufferKey ? new BufferClient({ apiKey: env.bufferKey }) : null;
  const channels = SOCIAL.channels;
  const posts = await postsBetween(db, new Date(now.getTime() - 2 * 86_400_000), new Date(now.getTime() + LEAD_MS + 60 * MIN));
  const ahead = (p: PostRow) => Date.parse(p.slotAt) - now.getTime();

  if (opts.dryRun) {
    await dryRun(client, posts, actions);
  } else {
    for (const p of posts) {
      const t = ahead(p);
      // Past or too close: settle the final status.
      if (t <= MIN_PUSH_AHEAD_MS) {
        if (p.status === "pushed" && t <= -OUTCOME_CHECK_AFTER_MS) {
          const a = await settleOutcome(db, client, p, now);
          actions.push(a);
          if (a.problem) ctx.setStatus("partial");
        } else if ((p.status === "generated" || p.status === "failed") && t <= 0) {
          await updatePost(db, p.id, { status: "missed", error: p.error ?? "not pushed before its slot" }, { expect: ["generated", "failed"] });
          actions.push({ post: p.id, action: "missed", error: p.error });
        }
        continue;
      }
      if (t > LEAD_MS) continue;
      try {
        if (p.status === "pushed") {
          const why = await recheckReason(db, data, gh, p.repos, now);
          if (why && client) {
            for (const id of Object.values(p.bufferIds)) await client.deletePost(id);
            await updatePost(db, p.id, { status: "skipped", error: `removed from Buffer: ${why}` }, { expect: ["pushed"] });
            actions.push({ post: p.id, action: "removed from Buffer", reason: why });
          } else actions.push({ post: p.id, action: "re-checked OK" });
          continue;
        }
        if (!(p.status === "generated" || p.status === "failed") || !p.slideUrls.length) continue;
        if (!client || !channels.length) {
          actions.push({ post: p.id, action: "waiting", reason: !client ? "BUFFER_API_KEY is not set" : "no Buffer channels in config/social.json" });
          continue;
        }
        const why = await recheckReason(db, data, gh, p.repos, now);
        if (why) {
          await updatePost(db, p.id, { status: "skipped", error: why }, { expect: ["generated", "failed"] });
          actions.push({ post: p.id, action: "skipped", reason: why });
          continue;
        }
        const urlProblem = await waitForUrls(p.slideUrls);
        if (urlProblem) throw new Error(urlProblem);
        const bufferIds = await pushToChannels(client, channels, {
          text: p.caption ?? "",
          dueAt: new Date(p.slotAt),
          images: await downloadSlides(p.slideUrls),
          title: String(p.meta.title ?? ""),
          altTexts: (p.meta.altTexts as string[] | undefined) ?? [],
          name: p.id,
        });
        const ok = await updatePost(db, p.id, { status: "pushed", bufferIds, error: null }, { expect: ["generated", "failed"] });
        if (!ok) {
          // skip-post ran meanwhile: take it back out of Buffer.
          for (const id of Object.values(bufferIds)) await client.deletePost(id).catch(() => {});
          actions.push({ post: p.id, action: "skipped meanwhile; removed again" });
        } else actions.push({ post: p.id, action: "pushed", channels: Object.keys(bufferIds).length, dueAt: p.slotAt });
      } catch (e) {
        const msg = (e as Error).message;
        await updatePost(db, p.id, { error: msg, ...(p.status === "generated" ? { status: "failed" as const } : {}) }, { expect: [p.status] });
        actions.push({ post: p.id, action: "push failed (retried next run)", error: msg.slice(0, 300) });
        ctx.setStatus("partial");
      }
    }
  }
  // Live reels share the channel: settle any whose slot has passed (also done by reels runs).
  if (client && !opts.dryRun) {
    try {
      const reels = parseReelsConfig(JSON.parse(readFileSync("config/reels.json", "utf8")));
      const lines: string[] = [];
      const r = await reelsPublicationCheck(db, client, reels.channel.id, now, (...l) => lines.push(...l));
      for (const l of lines) actions.push({ post: "reel", action: l.replace(/^- /, "") });
      if (r.problems) ctx.setStatus("partial");
    } catch (e) {
      actions.push({ post: "reel", action: "reels check failed", error: (e as Error).message.slice(0, 300) });
      ctx.setStatus("partial");
    }
  }
  ctx.meta.actions = actions;
  ctx.meta.bufferRequests = client?.requests ?? 0;
  if (!actions.length) ctx.setStatus("skipped");
  summary(
    [
      `### Carousels: push${opts.dryRun ? " (dry run: nothing created)" : ""}`,
      ``,
      ...actions.map((a) => `- \`${a.post ?? "-"}\` ${a.action}${a.reason ? `: ${a.reason}` : ""}${a.error ? `: ${a.error}` : ""}`),
    ].join("\n"),
  );
}

/**
 * A pushed post whose slot has passed: what Buffer did with it. Every channel sent → `published`;
 * any Buffer error, or not sent in time → `missed` with the reason; otherwise left `pushed`.
 */
export async function settleOutcome(db: Db, client: BufferClient | null, p: PostRow, now: Date): Promise<Record<string, unknown> & { problem: boolean }> {
  const late = now.getTime() - Date.parse(p.slotAt);
  if (!client) return { post: p.id, action: "outcome not checked", reason: "BUFFER_API_KEY is not set", problem: true };
  const links: Record<string, string | null> = {};
  try {
    for (const [ch, id] of Object.entries(p.bufferIds)) {
      const o = postOutcome(await client.getPost(id));
      if (o.kind === "sent") {
        links[ch] = o.link;
        continue;
      }
      let why: string | null;
      if (o.kind === "error") why = `Buffer reports a publishing error: ${o.message}`;
      else if ((o.status !== "sending" && late >= NOT_SENT_AFTER_MS) || late >= SENDING_GIVE_UP_MS) why = `Buffer had not sent it ${Math.round(late / MIN)} min after its slot (status=${o.status})`;
      else return { post: p.id, action: "waiting for Buffer", reason: `status ${o.status}`, problem: false };
      await updatePost(db, p.id, { status: "missed", error: `${why} (Buffer post ${id})` }, { expect: ["pushed"], now });
      return { post: p.id, action: "missed", error: why, problem: true };
    }
  } catch (e) {
    return { post: p.id, action: "outcome check failed (retried next run)", error: (e as Error).message.slice(0, 300), problem: true };
  }
  await updatePost(db, p.id, { status: "published", error: null, meta: { ...p.meta, links } }, { expect: ["pushed"], now });
  return { post: p.id, action: "published (Buffer sent it)", reason: Object.values(links).filter(Boolean).join(", "), problem: false };
}

/**
 * Draft test (Actions → social → mode "draft"): the newest stored post's slides are uploaded and
 * created as a Buffer draft on every configured channel, read back (draft, automatic publishing,
 * every slide attached), then deleted unless `keep`. Writes nothing to social_posts.
 */
export async function draftTest(
  db: Db,
  client: BufferClient,
  channels: readonly Pick<Channel, "id" | "service">[],
  opts: { keep: boolean; fetchImpl?: typeof fetch },
): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const row = await db.first<{ id: string }>("SELECT id FROM social_posts WHERE slide_urls != '[]' ORDER BY slot_at DESC LIMIT 1");
  const p = row ? await getPost(db, row.id) : null;
  if (!p) return { ok: false, lines: ["No stored post has slide images yet: nothing to test with."] };
  lines.push(`Testing with **${p.id}** (${p.slideUrls.length} slides, status ${p.status}).`);
  try {
    const ids = await pushToChannels(client, channels, {
      text: p.caption ?? "",
      dueAt: null,
      images: await downloadSlides(p.slideUrls, opts.fetchImpl),
      title: String(p.meta.title ?? ""),
      altTexts: (p.meta.altTexts as string[] | undefined) ?? [],
      name: `draft-${p.id}`,
    });
    for (const [ch, id] of Object.entries(ids)) lines.push(`- Channel ${ch}: draft ${id} verified (status draft, automatic publishing, ${p.slideUrls.length} images).`);
    if (opts.keep) lines.push("", "Kept in Buffer (keep_draft): delete the draft there when you've looked at it.");
    else {
      for (const id of Object.values(ids)) await client.deletePost(id);
      lines.push("", "Draft deleted again.");
    }
    lines.push("", "**PASS:** carousels can be pushed to Buffer.");
    return { ok: true, lines };
  } catch (e) {
    lines.push("", `**FAIL:** ${(e as Error).message}`, "", "Anything created was deleted again.");
    return { ok: false, lines };
  }
}

/** Dry run: list the Buffer channels and build (not send) each due post's payload. */
async function dryRun(client: BufferClient | null, posts: PostRow[], actions: Record<string, unknown>[]) {
  if (!client) {
    actions.push({ action: "dry run", reason: "BUFFER_API_KEY is not set" });
    return;
  }
  let channels: Channel[] = [];
  try {
    channels = await client.channels();
  } catch (e) {
    actions.push({ action: "list channels failed", error: (e as Error).message });
    return;
  }
  const schema = await client.schemaCheck();
  summary(
    [
      `### Buffer channels`,
      ``,
      `Copy the ids you want into \`config/social.json\` → \`channels\` (e.g. \`{ "id": "…", "service": "instagram" }\`).`,
      ``,
      `| id | service | name | type | queue paused | disconnected |`,
      `|---|---|---|---|---|---|`,
      ...channels.map((c) => `| \`${c.id}\` | ${c.service} | ${c.displayName ?? c.name} | ${c.type ?? ""} | ${c.isQueuePaused ?? ""} | ${c.isDisconnected ?? ""} |`),
      ``,
      `### Buffer schema check`,
      ``,
      schema.problems.length ? `**Problems:** ${schema.problems.join("; ")}` : "createPost, image URLs and metadata inputs are as expected.",
      `- CreatePostInput: ${schema.createPost.map((f) => `${f.name}${f.required ? "!" : ""}`).join(", ")}`,
      `- ImageAssetInput: ${schema.image.map((f) => `${f.name}${f.required ? "!" : ""}`).join(", ")}`,
      `- InstagramPostMetadataInput: ${schema.instagram?.map((f) => `${f.name}${f.required ? "!" : ""}`).join(", ") ?? "missing"}`,
      `- TikTokPostMetadataInput: ${schema.tiktok?.map((f) => `${f.name}${f.required ? "!" : ""}`).join(", ") ?? "missing"}`,
      ``,
    ].join("\n"),
  );
  for (const p of posts.filter((x) => x.status === "generated")) {
    for (const ch of channels.filter((c) => ["instagram", "tiktok"].includes(c.service))) {
      try {
        const input = await client.buildInput({
          channel: ch,
          text: p.caption ?? "",
          dueAt: new Date(p.slotAt),
          assetIds: p.slideUrls.map((_, i) => `asset-${i + 1}`), // uploaded at push time
          title: String(p.meta.title ?? ""),
          altTexts: (p.meta.altTexts as string[] | undefined) ?? [],
        });
        actions.push({ post: p.id, action: `payload OK for ${ch.service} ${ch.id} (${(input.assets as unknown[]).length} images)` });
      } catch (e) {
        actions.push({ post: p.id, action: `payload problem for ${ch.service} ${ch.id}`, error: (e as Error).message });
      }
    }
  }
  actions.push({ action: "dry run", reason: `${channels.length} channel(s) found` });
}

// ---------------------------------------------------------------------------
// skip-post
// ---------------------------------------------------------------------------

export async function skipPost(db: Db, id: string, reason: string, client: BufferClient | null, now = new Date()): Promise<string> {
  const row = await getPost(db, id);
  if (!row) {
    const slot = slotFromId(id, SOCIAL);
    if (!slot) throw new Error(`"${id}" is not a post id (daily-YYYY-MM-DD-HHMM for ${SOCIAL.daily.join("/")}, or weekly-YYYY-MM-DD on a ${SOCIAL.weekly.weekday})`);
    await insertPost(db, { id, kind: slot.kind, slotAt: slot.at, status: "skipped", error: `skip-post: ${reason}` }, now);
    return `${id} was not generated yet: marked skipped, it won't be generated`;
  }
  const ids = Object.values(row.bufferIds);
  if (ids.length) {
    if (!client) throw new Error(`${id} is in Buffer but BUFFER_API_KEY is not set`);
    for (const b of ids) await client.deletePost(b);
  }
  await updatePost(db, id, { status: "skipped", error: `skip-post: ${reason}` }, { now });
  return `${id}: ${ids.length ? `removed from Buffer (${ids.length} channel post${ids.length === 1 ? "" : "s"}) and ` : ""}marked skipped (was ${row.status})`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function cli() {
  const [cmd, ...rest] = process.argv.slice(2);
  const dryRun = rest.includes("--dry-run") || process.env.SOCIAL_DRY_RUN === "1";
  if (cmd === "run") {
    // SOCIAL_NOW: local testing only (pretend it's another time, e.g. 3 h before a slot).
    const clock = () => (process.env.SOCIAL_NOW ? new Date(process.env.SOCIAL_NOW) : new Date());
    const data = loadData();
    const g = await runJob("social:generate", (ctx) => generate(ctx, data, clock(), { dryRun }));
    const p = await runJob("social:push", (ctx) => push(ctx, data, clock(), { dryRun }));
    // partial = a slot failed, was missed or couldn't be checked: red run (GitHub emails).
    process.exitCode = [g.status, p.status].some((x) => x === "failed" || x === "partial") ? 1 : 0;
    return;
  }
  if (cmd === "draft") {
    const keep = rest.includes("--keep") || process.env.SOCIAL_KEEP_DRAFT === "1";
    await main("social:draft", async (ctx) => {
      if (!env.bufferKey) throw new Error("BUFFER_API_KEY is not set");
      const r = await draftTest(ctx.jobDb.ops, new BufferClient({ apiKey: env.bufferKey }), SOCIAL.channels, { keep });
      summary(["### Carousels: Buffer draft test", "", ...r.lines].join("\n"));
      ctx.meta.draftTest = r.ok ? "pass" : "fail";
      if (!r.ok) throw new Error("draft test failed (see summary)");
    });
    return;
  }
  if (cmd === "skip") {
    const id = rest.find((a) => !a.startsWith("--"));
    const ri = rest.indexOf("--reason");
    const reason = ri >= 0 ? (rest[ri + 1] ?? "") : "";
    if (!id) {
      console.error('usage: jobs/social.ts skip <post-id> --reason "…"');
      process.exit(2);
    }
    await main("social:skip", async (ctx) => {
      const msg = await skipPost(ctx.jobDb.ops, id, reason || "no reason given", env.bufferKey ? new BufferClient({ apiKey: env.bufferKey }) : null);
      ctx.meta.post = id;
      ctx.meta.result = msg;
      summary(`### skip-post\n\n${msg}`);
    });
    return;
  }
  console.error('usage: jobs/social.ts run [--dry-run] | draft [--keep] | skip <post-id> --reason "…"');
  process.exit(2);
}

if (process.argv[1]?.endsWith("social.ts")) void cli();
