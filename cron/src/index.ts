/**
 * gitrepos-cron: a tiny Worker whose Cron Trigger (every 10 min, Workers Free) dispatches the
 * pipeline workflows on schedule, because GitHub's own cron skips most runs.
 *
 *  - Each tick lists recent runs (one GitHub API call), decides with plan.ts which workflow's
 *    slot is due and dispatches at most one (workflow_dispatch on main).
 *  - Skips a workflow that is already queued/running, and dispatches nothing while another run
 *    is waiting in the data-branch concurrency queue (a new one would cancel it).
 *  - Honesty check: reads the site's /status.json; if the data is older than 2.5 h it logs
 *    `stale` and re-dispatches hourly (at most every 50 min) even mid-slot.
 *  - Logs every decision to Workers Logs, and dispatches/errors/stale alerts to D1 dispatch_log.
 *  - Reels: every tick in a slot's pickup window (evening 19:30–20:25 daily, morning 04:05–06:05 Tue,
 *    Thu, Sat, Sun; UK), dispatches reels.yml (own concurrency group, alongside the above) until that
 *    slot is settled in D1 reels_journal.
 *  - 30 min after a live reel's publish time, dispatches reels.yml once more to read it back.
 *  - Extras: dispatches extras.yml hourly 08:00–20:00 UK (launch check + promo Story), and once 30 min
 *    after each live launch post or Story to read it back.
 *  - TikTok and YouTube (config/channels.json, D1 channel_posts) are posted by the same workflows (TikTok
 *    through Buffer, YouTube Shorts with the YouTube API); the Worker keeps dispatching reels.yml while a
 *    live channel still needs today's reel, and shows and alerts on them per channel. A refusal that
 *    won't change on retry is ERROR: one alert, no more dispatches for it.
 *  - Learning: dispatches learn.yml once a day from 02:00 UK (retried hourly until 05:00 while there is
 *    no report), and shows its last report (D1 learn_reports) and competitor readings (competitor_reads).
 *  - Long-form video: dispatches longform.yml for the weekly render (Saturday 10:00 UK, retried until
 *    Sunday 14:00) and to follow a live video and its teasers on Sunday (D1 longform_videos).
 *  - Alerts: carousels, reels, launch posts and Stories not confirmed sent an hour after their slot, and Buffer schema
 *    changes (checked hourly, no key needed). Each new alert gets one dispatch_log `error` row.
 *  - GET /health: `alerts` first, then token status, site data age, carousel slots, reels, launches, story,
 *    channels, recent dispatch log (JSON).
 * Secret: GITHUB_DISPATCH_TOKEN (fine-grained PAT: moabbas7/gitrepos only, Actions read+write).
 */
import channelsConfig from "../../config/channels.json";
import competitorsConfig from "../../config/competitors.json";
import launchesConfig from "../../config/launches.json";
import learningConfig from "../../config/learning.json";
import longformConfig from "../../config/longform.json";
import reelsConfig from "../../config/reels.json";
import storyConfig from "../../config/story.json";
import {
  BUFFER_SCHEMA_QUERY,
  bufferSchemaProblems,
  CHANNEL_NAMES,
  channelAlerts,
  competitorAlerts,
  competitorsHealth,
  EXTRAS,
  extrasAlerts,
  extrasDecision,
  LEARN,
  learnAlerts,
  learnDecision,
  learnHealth,
  LONGFORM,
  longformAlerts,
  longformDecision,
  longformHealth,
  newAlerts,
  plan,
  postNowCheckTimes,
  readSiteStatus,
  reelChannelsPending,
  reelCheckSlotNow,
  REELS,
  reelSlotAt,
  reelSlotNow,
  reelSlotsOn,
  reelsAlerts,
  reelsCheckDecision,
  reelsDecision,
  socialHealth,
  toRunInfo,
  ukClock,
  WORKFLOWS,
  type Alert,
  type ChannelPostRow,
  type ChannelSource,
  type CompetitorReadRow,
  type ExtrasPostRow,
  type LaunchCheckRow,
  type LearnReportRow,
  type LongformRow,
  type LongformTeaserRow,
  type ReelRow,
  type ReelSlotSpec,
  type RunInfo,
  type SiteStatusResult,
  type SocialPostRow,
} from "./plan";

export interface Env {
  DB: D1Database;
  GITHUB_DISPATCH_TOKEN?: string;
  REPO: string;
  REF: string;
  SITE_URL: string;
}

const STALE_AFTER_MS = 2.5 * 3600_000;
const UA = "gitrepos-cron (+https://github.com/moabbas7/gitrepos)";

function gh(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`https://api.github.com/repos/${env.REPO}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": UA,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

async function logRow(env: Env, now: Date, workflow: string, action: "dispatched" | "skipped" | "error" | "stale", detail: string) {
  console.log(JSON.stringify({ workflow, action, detail }));
  try {
    await env.DB.prepare("INSERT INTO dispatch_log (ts, workflow, action, detail) VALUES (?, ?, ?, ?)")
      .bind(now.toISOString(), workflow, action, detail.slice(0, 500))
      .run();
  } catch (e) {
    console.error(`dispatch_log write failed: ${String(e)}`);
  }
}

/** Data age from the site's /status.json (see readSiteStatus in plan.ts). */
export function siteStatus(env: Env, now: Date): Promise<SiteStatusResult> {
  return readSiteStatus(fetch, env.SITE_URL, now, UA);
}

async function recentRuns(env: Env, now: Date): Promise<RunInfo[]> {
  const since = new Date(now.getTime() - 26 * 3600_000).toISOString().slice(0, 19);
  const res = await gh(env, `/actions/runs?per_page=100&created=${encodeURIComponent(`>=${since}Z`)}`);
  if (!res.ok) throw new Error(`list runs: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { workflow_runs: Parameters<typeof toRunInfo>[0][] };
  return body.workflow_runs.map(toRunInfo);
}

export async function tick(env: Env, now: Date): Promise<void> {
  // Once an hour is enough for repeated problems (missing token, stale site) in D1; every tick
  // still goes to Workers Logs.
  const firstTickOfHour = now.getUTCMinutes() < 10;
  if (!env.GITHUB_DISPATCH_TOKEN) {
    if (firstTickOfHour) await logRow(env, now, "-", "error", "GITHUB_DISPATCH_TOKEN is not set (see README: Reliable schedule)");
    else console.error("GITHUB_DISPATCH_TOKEN is not set");
    return;
  }
  const [runs, status] = await Promise.all([recentRuns(env, now), siteStatus(env, now)]);
  if (status.error) console.error(`site status unavailable: ${status.error}`);
  const stale = status.ageMs !== null && status.ageMs > STALE_AFTER_MS;
  if (stale && firstTickOfHour) {
    await logRow(env, now, "-", "stale", `site data is ${Math.round(status.ageMs! / 60_000)} min old (rankedAt ${status.rankedAt})`);
  }

  // A post-now carousel (social.yml mode post-now) gets its check run 30 min after its own dueAt.
  let socialChecks: Date[] = [];
  try {
    socialChecks = postNowCheckTimes(await socialRows(env, now));
  } catch (e) {
    console.error(`social_posts unavailable for post-now checks: ${String(e)}`);
  }
  const p = plan(now, runs, { stale, socialChecks });
  for (const d of p.decisions) console.log(JSON.stringify({ workflow: d.workflow, action: d.action, reason: d.reason }));
  // Due but blocked by a waiting run: worth a D1 row (rare). Everything else is routine and only
  // goes to Workers Logs.
  for (const d of p.decisions) if (d.action === "skip" && d.blocked) await logRow(env, now, d.workflow, "skipped", d.reason);
  if (p.dispatch) {
    const wf = p.dispatch;
    await dispatch(env, now, wf, p.decisions.find((d) => d.workflow === wf)?.reason ?? "");
  }
  await reelsTick(env, now, runs);
  await extrasTick(env, now, runs);
  await learnTick(env, now, runs);
  await longformTick(env, now, runs);
  await alertTick(env, now, firstTickOfHour);
}

/** Buffer's public schema: problems with the fields our payloads use ([] when fine). */
async function bufferSchema(): Promise<{ problems: string[]; error: string | null }> {
  try {
    const res = await fetch("https://api.buffer.com", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ query: BUFFER_SCHEMA_QUERY }),
    });
    if (!res.ok) return { problems: [], error: `Buffer schema: HTTP ${res.status}` };
    const j = (await res.json()) as { data?: Parameters<typeof bufferSchemaProblems>[0] };
    return { problems: bufferSchemaProblems(j.data, LIVE_CHANNELS), error: null };
  } catch (e) {
    return { problems: [], error: `Buffer schema: ${String((e as Error)?.message ?? e)}` };
  }
}

async function socialRows(env: Env, now: Date): Promise<SocialPostRow[]> {
  const from = new Date(now.getTime() - 4 * 86_400_000).toISOString();
  return (await env.DB.prepare("SELECT id, slot_at, status, error, meta FROM social_posts WHERE slot_at >= ? ORDER BY slot_at").bind(from).all<SocialPostRow>()).results;
}

async function reelRows(env: Env, now: Date): Promise<ReelRow[]> {
  const from = new Date(now.getTime() - 4 * 86_400_000).toISOString().slice(0, 10);
  return (await env.DB.prepare("SELECT folder, date_uk, slot, slot_at, status, note FROM reels_journal WHERE mode = 'live' AND date_uk >= ?").bind(from).all<ReelRow>()).results;
}

const LIVE_CHANNELS = CHANNEL_NAMES.filter((n) => channelsConfig[n].mode === "live");

/** Last 4 days of TikTok and YouTube posts. */
async function channelRows(env: Env, now: Date): Promise<ChannelPostRow[]> {
  const from = new Date(now.getTime() - 4 * 86_400_000).toISOString();
  return (
    await env.DB.prepare("SELECT id, post_id, channel, kind, date_uk, slot_at, status, note, link, attempts, updated_at, via, youtube_id FROM channel_posts WHERE slot_at >= ? ORDER BY slot_at").bind(from).all<ChannelPostRow>()
  ).results;
}

/** Instagram posts of the last 4 days that went into Buffer (post-now carousels are Instagram only). */
async function channelSources(env: Env, now: Date): Promise<ChannelSource[]> {
  const from = new Date(now.getTime() - 4 * 86_400_000).toISOString();
  return (
    await env.DB.prepare(
      `SELECT id AS post_id, kind, slot_at FROM social_posts WHERE slot_at >= ?1 AND status IN ('pushed', 'published') AND json_extract(meta, '$.postNow') IS NULL
       UNION ALL SELECT id, 'launch', slot_at FROM launch_posts WHERE mode = 'live' AND slot_at >= ?1 AND status IN ('SCHEDULED', 'PUBLISHED')
       UNION ALL SELECT folder, 'reel', slot_at FROM reels_journal WHERE mode = 'live' AND slot_at >= ?1 AND status IN ('SCHEDULED', 'PUBLISHED')`,
    )
      .bind(from)
      .all<ChannelSource>()
  ).results;
}

/** The channels section of /health: per channel its mode and last posts, newest first. */
async function channelsHealth(env: Env, now: Date) {
  let rows: ChannelPostRow[] = [];
  let error: string | null = null;
  try {
    rows = await channelRows(env, now);
  } catch (e) {
    error = `unavailable: ${String(e).slice(0, 160)}`;
  }
  return Object.fromEntries(
    CHANNEL_NAMES.map((n) => [
      n,
      {
        mode: channelsConfig[n].mode,
        handle: `@${channelsConfig[n].handle}`,
        via: n === "youtube" ? "YouTube Data API" : "Buffer",
        ...(error
          ? { error }
          : {
              posts: rows
                .filter((r) => r.channel === n)
                .slice(-6)
                .reverse()
                .map((r) => ({ post: r.post_id, kind: r.kind, at: r.slot_at, status: r.status, note: r.note?.slice(0, 200) ?? null, link: r.link, ...(r.via === "youtube" ? { via: "youtube api", youtubeId: r.youtube_id ?? null } : {}) })),
            }),
      },
    ]),
  );
}

const LAUNCHES_MODE = launchesConfig.mode as "dry-run" | "live";
const STORY_MODE = storyConfig.mode as "dry-run" | "live";

/** Last 4 days of launch posts or Stories in their current mode. */
async function extrasRows(env: Env, now: Date, table: "launch_posts" | "promo_stories", mode: string): Promise<ExtrasPostRow[]> {
  const from = new Date(now.getTime() - 4 * 86_400_000).toISOString();
  return (
    await env.DB.prepare(`SELECT id, slot_at, status, note, link, updated_at FROM ${table} WHERE mode = ? AND slot_at >= ? ORDER BY slot_at`).bind(mode, from).all<ExtrasPostRow>()
  ).results;
}

async function lastLaunchCheck(env: Env): Promise<LaunchCheckRow | null> {
  const r = await env.DB.prepare("SELECT started_at, status, error, meta FROM job_runs WHERE job = 'extras:launches' AND status <> 'running' ORDER BY id DESC LIMIT 1").first<{
    started_at: string;
    status: string;
    error: string | null;
    meta: string | null;
  }>();
  if (!r) return null;
  let m: { result?: string; sources?: Record<string, number | string> } = {};
  try {
    m = JSON.parse(r.meta ?? "{}");
  } catch {
    /* shown without details */
  }
  return { at: r.started_at, status: r.status, result: m.result ?? r.error?.split("\n")[0].slice(0, 200) ?? null, sources: m.sources ?? {} };
}

async function extrasState(env: Env, now: Date) {
  const [launches, stories, lastCheck] = await Promise.all([extrasRows(env, now, "launch_posts", LAUNCHES_MODE), extrasRows(env, now, "promo_stories", STORY_MODE), lastLaunchCheck(env)]);
  return { launches, stories, lastCheck };
}

async function extrasTick(env: Env, now: Date, runs: readonly RunInfo[]) {
  let live: ExtrasPostRow[] = [];
  try {
    const s = await extrasState(env, now);
    live = [...(LAUNCHES_MODE === "live" ? s.launches : []), ...(STORY_MODE === "live" ? s.stories : [])];
  } catch (e) {
    // Tables unreadable (e.g. migration not applied): dispatch anyway; the job's pre-flight says why.
    console.error(`extras tables unavailable: ${String(e)}`);
  }
  try {
    // Launch posts on TikTok get the same read-back run.
    live.push(...(await channelRows(env, now)).filter((r) => r.kind === "launch"));
  } catch (e) {
    console.error(`channel_posts unavailable: ${String(e)}`);
  }
  const d = extrasDecision(now, runs, live);
  console.log(JSON.stringify({ workflow: EXTRAS.workflow, action: d.dispatch ? "dispatch" : "idle", reason: d.reason }));
  if (d.dispatch) await dispatch(env, now, EXTRAS.workflow, d.reason);
}

/** The newest learning report, and whether the Worker ever started a run. */
async function learnState(env: Env): Promise<{ last: LearnReportRow | null; started: boolean }> {
  const last = await env.DB.prepare("SELECT day, status, public, updated_at FROM learn_reports ORDER BY day DESC LIMIT 1").first<LearnReportRow>();
  const started = !!last || !!(await env.DB.prepare("SELECT 1 AS x FROM dispatch_log WHERE workflow = ? AND action = 'dispatched' LIMIT 1").bind(LEARN.workflow).first());
  return { last, started };
}

async function learnTick(env: Env, now: Date, runs: readonly RunInfo[]) {
  try {
    const d = learnDecision(now, runs, (await learnState(env)).last);
    console.log(JSON.stringify({ workflow: LEARN.workflow, action: d.dispatch ? "dispatch" : "idle", reason: d.reason }));
    if (d.dispatch) await dispatch(env, now, LEARN.workflow, d.reason);
  } catch (e) {
    console.error(`learning tick: ${String(e)}`);
  }
}

/** Long-form videos and teasers of the last 9 days, and whether this weekend's run was started. */
async function longformState(env: Env, now: Date): Promise<{ rows: LongformRow[]; teasers: LongformTeaserRow[]; started: boolean }> {
  const from = new Date(now.getTime() - 9 * 86_400_000).toISOString();
  const recent = new Date(now.getTime() - 3 * 86_400_000).toISOString();
  const [rows, teasers, started] = await Promise.all([
    env.DB.prepare("SELECT id, mode, week, publish_at, status, variant, title, youtube_id, privacy, processing, duration_sec, thumbnail, problem, note, attempts, updated_at FROM longform_videos WHERE publish_at >= ? ORDER BY publish_at, updated_at").bind(from).all<LongformRow>(),
    env.DB.prepare("SELECT video_id, channel, slot_at, status, link, note, updated_at FROM longform_teasers WHERE slot_at >= ? ORDER BY slot_at").bind(from).all<LongformTeaserRow>(),
    env.DB.prepare("SELECT 1 AS x FROM dispatch_log WHERE workflow = ? AND action = 'dispatched' AND ts >= ? LIMIT 1").bind(LONGFORM.workflow, recent).first(),
  ]);
  return { rows: rows.results, teasers: teasers.results, started: !!started };
}

async function longformTick(env: Env, now: Date, runs: readonly RunInfo[]) {
  try {
    const s = await longformState(env, now);
    const d = longformDecision(now, runs, longformConfig.mode, s.rows, s.teasers);
    console.log(JSON.stringify({ workflow: LONGFORM.workflow, action: d.dispatch ? "dispatch" : "idle", reason: d.reason }));
    if (d.dispatch) await dispatch(env, now, LONGFORM.workflow, d.reason);
  } catch (e) {
    console.error(`longform tick: ${String(e)}`);
  }
}

async function longformSection(env: Env, now: Date) {
  try {
    const s = await longformState(env, now);
    return longformHealth(longformConfig.mode, s.rows, s.teasers);
  } catch (e) {
    return { mode: longformConfig.mode, error: `unavailable: ${String(e).slice(0, 160)}` };
  }
}

async function learningHealth(env: Env) {
  try {
    return learnHealth((await learnState(env)).last, learningConfig.learning);
  } catch (e) {
    return { switch: learningConfig.learning, error: `unavailable: ${String(e).slice(0, 160)}` };
  }
}

/** What the competitors steps read; the site by its host. Empty when switched off. */
const COMPETITORS = competitorsConfig.competitors === "on" ? [...competitorsConfig.accounts.map((a) => `instagram:${a}`), `site:${new URL(competitorsConfig.site).host}`] : [];

async function competitorRows(env: Env, now: Date): Promise<CompetitorReadRow[]> {
  const from = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  return (await env.DB.prepare("SELECT day, source, status, method, posts, reason, updated_at FROM competitor_reads WHERE day >= ? ORDER BY day DESC").bind(from).all<CompetitorReadRow>()).results;
}

async function competitorsSection(env: Env, now: Date) {
  if (!COMPETITORS.length) return { switch: "off" };
  try {
    return { switch: "on", ...competitorsHealth(await competitorRows(env, now), COMPETITORS) };
  } catch (e) {
    return { switch: "on", error: `unavailable: ${String(e).slice(0, 160)}` };
  }
}

/** Launch and Story sections of /health. */
async function extrasHealth(env: Env, now: Date) {
  const show = (r: ExtrasPostRow) => ({ id: r.id, at: r.slot_at, status: r.status, note: r.note?.slice(0, 200) ?? null, link: r.link });
  try {
    const s = await extrasState(env, now);
    const today = `story-${ukClock(now).date}`;
    const t = s.stories.find((r) => r.id === today);
    return {
      launches: { mode: LAUNCHES_MODE, lastCheck: s.lastCheck, posts: s.launches.slice(-3).map(show) },
      story: { mode: STORY_MODE, time: `${storyConfig.time} UK`, today: t ? show(t) : "not prepared yet", recent: s.stories.filter((r) => r.id !== today).slice(-3).map(show) },
    };
  } catch (e) {
    const error = `unavailable: ${String(e).slice(0, 160)}`;
    return { launches: { mode: LAUNCHES_MODE, error }, story: { mode: STORY_MODE, error } };
  }
}

/** Carousel, reel, launch and Story alerts from D1 (an unreadable table is itself an alert). */
async function postAlerts(env: Env, now: Date) {
  let social: ReturnType<typeof socialHealth> | null = null;
  const alerts: Alert[] = [];
  try {
    social = socialHealth(now, await socialRows(env, now));
    alerts.push(...social.alerts);
  } catch (e) {
    alerts.push({ kind: "social", message: `social_posts unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  try {
    alerts.push(...reelsAlerts(now, await reelRows(env, now), REELS_MODE === "live", await reelsStarted(env)));
  } catch (e) {
    alerts.push({ kind: "reels", message: `reels_journal unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  if (LAUNCHES_MODE === "live" || STORY_MODE === "live") {
    try {
      alerts.push(...extrasAlerts(now, { ...(await extrasState(env, now)), launchesLive: LAUNCHES_MODE === "live", storyLive: STORY_MODE === "live" }));
    } catch (e) {
      alerts.push({ kind: "extras", message: `launch_posts / promo_stories unreadable: ${String(e).slice(0, 160)}`, since: null });
    }
  }
  try {
    alerts.push(...channelAlerts(now, await channelRows(env, now), LIVE_CHANNELS, LIVE_CHANNELS.length ? await channelSources(env, now) : []));
  } catch (e) {
    if (LIVE_CHANNELS.length) alerts.push({ kind: "channels", message: `channel_posts unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  try {
    const l = await learnState(env);
    alerts.push(...learnAlerts(now, l.last, l.started));
  } catch (e) {
    alerts.push({ kind: "learning", message: `learn_reports unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  try {
    if (COMPETITORS.length) alerts.push(...competitorAlerts(now, await competitorRows(env, now), COMPETITORS));
  } catch (e) {
    alerts.push({ kind: "competitors", message: `competitor_reads unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  try {
    const s = await longformState(env, now);
    alerts.push(...longformAlerts(now, longformConfig.mode, s.rows, s.teasers, s.started));
  } catch (e) {
    alerts.push({ kind: "longform", message: `longform_videos unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  return { social, alerts };
}

/** One dispatch_log row per alert as it becomes due, and an hourly Buffer schema check. */
async function alertTick(env: Env, now: Date, firstTickOfHour: boolean) {
  const { alerts } = await postAlerts(env, now);
  for (const a of newAlerts(now, alerts)) await logRow(env, now, a.kind === "social" ? "social.yml" : a.kind === "extras" ? EXTRAS.workflow : a.kind === "longform" ? LONGFORM.workflow : a.kind === "channels" ? "channels" : a.kind === "learning" || a.kind === "competitors" ? LEARN.workflow : REELS.workflow, "error", `ALERT ${a.message}`);
  if (firstTickOfHour) {
    const b = await bufferSchema();
    if (b.problems.length) await logRow(env, now, "buffer", "error", `ALERT Buffer API changed: ${b.problems.join("; ")}`);
    else if (b.error) console.error(b.error);
  }
}

async function dispatch(env: Env, now: Date, wf: string, reason: string) {
  const res = await gh(env, `/actions/workflows/${wf}/dispatches`, { method: "POST", body: JSON.stringify({ ref: env.REF }) });
  if (res.status === 204) await logRow(env, now, wf, "dispatched", reason);
  else await logRow(env, now, wf, "error", `dispatch failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

const REELS_MODE = reelsConfig.mode as "dry-run" | "draft" | "live";

/**
 * First dispatch of reels.yml per slot (ms), so a new slot isn't "missing" before its first window.
 * Dispatch reasons name the slot; older evening dispatches didn't, so any other one counts for it.
 */
async function reelsStarted(env: Env): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  for (const s of REELS.slots) {
    const others = REELS.slots.filter((x) => x.slot !== s.slot).map((x) => x.slot);
    const legacy = s.slot === "evening" ? ` OR (${others.map(() => "detail NOT LIKE ?").join(" AND ") || "1"})` : "";
    const r = await env.DB.prepare(`SELECT MIN(ts) AS ts FROM dispatch_log WHERE workflow = ? AND action = 'dispatched' AND (detail LIKE ?${legacy})`)
      .bind(REELS.workflow, `%${s.slot}%`, ...(legacy ? others.map((o) => `%${o}%`) : []))
      .first<{ ts: string | null }>();
    out[s.slot] = r?.ts ? Date.parse(r.ts) : null;
  }
  return out;
}

/**
 * Whether the current reels mode has nothing left to do for `slot` today: it has a journal row (live,
 * dry-run), or the one draft exists (draft). Throws if D1 can't be read.
 */
async function reelsSettled(env: Env, now: Date, slot: ReelSlotSpec): Promise<{ settled: boolean; scheduled: boolean }> {
  const row =
    REELS_MODE === "draft"
      ? await env.DB.prepare("SELECT status FROM reels_journal WHERE mode = 'draft' AND channel_id = ? LIMIT 1").bind(reelsConfig.channel.id).first<{ status: string }>()
      : await env.DB.prepare("SELECT status FROM reels_journal WHERE date_uk = ? AND slot = ? AND mode = ? LIMIT 1").bind(ukClock(now).date, slot.slot, REELS_MODE).first<{ status: string }>();
  return { settled: !!row, scheduled: REELS_MODE === "live" && row?.status === "SCHEDULED" };
}

/**
 * The slot's reel on TikTok and YouTube, once Instagram's slot is settled. `pending`: a live channel
 * still needs it (never when no reel was accepted: those journal rows have no caption hash). `open`:
 * waiting for Buffer to confirm it was sent. An unreadable table must not affect Instagram: nothing to do.
 */
async function reelChannels(env: Env, now: Date, slot: ReelSlotSpec): Promise<{ pending: boolean; open: boolean }> {
  try {
    const { date } = ukClock(now);
    const at = reelSlotAt(date, slot);
    const rows = (await channelRows(env, now)).filter((r) => r.kind === "reel" && Date.parse(r.slot_at) === Date.parse(at));
    const open = rows.some((r) => ["SCHEDULED", "CHECK", "IN_FLIGHT"].includes(r.status));
    if (!LIVE_CHANNELS.length || !reelChannelsPending(now, rows, LIVE_CHANNELS, at)) return { pending: false, open };
    const accepted = await env.DB.prepare("SELECT 1 AS x FROM reels_journal WHERE date_uk = ? AND slot = ? AND mode = 'live' AND caption_sha256 IS NOT NULL LIMIT 1").bind(date, slot.slot).first();
    return { pending: !!accepted, open };
  } catch (e) {
    console.error(`channel_posts unavailable: ${String(e)}`);
    return { pending: false, open: false };
  }
}

async function slotState(env: Env, now: Date, slot: ReelSlotSpec | null) {
  let st = { settled: false, scheduled: false };
  if (!slot) return st;
  try {
    st = await reelsSettled(env, now, slot);
    if (REELS_MODE === "live" && st.settled) {
      const c = await reelChannels(env, now, slot);
      st = { settled: !c.pending, scheduled: st.scheduled || c.open };
    }
  } catch (e) {
    // Journal unreadable (e.g. migration not applied): dispatch anyway; the job's pre-flight says why.
    console.error(`reels_journal unavailable: ${String(e)}`);
  }
  return st;
}

async function reelsTick(env: Env, now: Date, runs: readonly RunInfo[]) {
  const d = reelsDecision(now, runs, (await slotState(env, now, reelSlotNow(now))).settled);
  const c = reelsCheckDecision(now, runs, (await slotState(env, now, reelCheckSlotNow(now))).scheduled);
  console.log(JSON.stringify({ workflow: REELS.workflow, action: d.dispatch || c.dispatch ? "dispatch" : "idle", reason: d.dispatch ? d.reason : c.reason }));
  if (d.dispatch) await dispatch(env, now, REELS.workflow, `${d.reason} (mode ${REELS_MODE})`);
  else if (c.dispatch) await dispatch(env, now, REELS.workflow, c.reason);
}

interface ReelsJournalRow {
  folder: string;
  mode: string;
  status: string;
  date_uk: string;
  slot: string;
  updated_at: string;
  note: string | null;
}

const short = (n: string | null | undefined) => (n ? n.slice(0, 200) : null);

/**
 * Reels for /health: today's slots side by side (morning on its days, evening every day), each with
 * Instagram, TikTok and YouTube status and note (a skipped YouTube copy shows why), plus the last
 * few journal rows.
 */
async function reelsHealth(env: Env, now: Date) {
  const { date } = ukClock(now);
  const todays = reelSlotsOn(date);
  const windows = REELS.slots.map((s) => `${s.slot}: ready by ${s.readyBy}, window ${s.window.start}–${s.window.cutoff}, publish ${s.time} UK`).join(" · ");
  try {
    const recent = (
      await env.DB.prepare("SELECT folder, mode, status, date_uk, slot, updated_at, note FROM reels_journal ORDER BY updated_at DESC LIMIT 6").all<ReelsJournalRow>()
    ).results.map((r) => ({ ...r, note: r.note ? r.note.slice(0, 160) : null }));
    const journal = (
      await env.DB.prepare("SELECT folder, status, slot, note FROM reels_journal WHERE date_uk = ? AND mode = ? ORDER BY created_at").bind(date, REELS_MODE).all<{ folder: string; status: string; slot: string; note: string | null }>()
    ).results;
    let channels: ChannelPostRow[] = [];
    try {
      channels = (await channelRows(env, now)).filter((r) => r.kind === "reel");
    } catch {
      /* shown without the channels */
    }
    const today = Object.fromEntries(
      REELS.slots.map((s) => {
        if (!todays.includes(s)) return [s.slot, `no ${s.slot} reel today`];
        const ig = journal.find((r) => r.slot === s.slot);
        const at = reelSlotAt(date, s);
        const ch = (n: string) => {
          const r = channels.find((x) => x.channel === n && Date.parse(x.slot_at) === Date.parse(at));
          return r ? { status: r.status, note: short(r.note), link: r.link, ...(r.via === "youtube" ? { youtubeId: r.youtube_id ?? null } : {}) } : "no post yet";
        };
        return [s.slot, { publish: `${s.time} UK`, readyBy: `${s.readyBy} UK`, folder: ig?.folder ?? null, instagram: ig ? { status: ig.status, note: short(ig.note) } : "no entry yet", tiktok: ch("tiktok"), youtube: ch("youtube") }];
      }),
    );
    const line = todays.map((s) => {
      const ig = journal.find((r) => r.slot === s.slot);
      return `${s.slot}: ${ig ? `${ig.status} (${ig.folder})` : "no entry yet"}`;
    });
    return { line: `mode ${REELS_MODE} · ${date} ${line.join(" · ")}`, schedule: windows, today, recent };
  } catch (e) {
    return { line: `mode ${REELS_MODE} · journal unavailable: ${String(e).slice(0, 120)}`, schedule: windows, recent: [] };
  }
}

async function health(env: Env): Promise<Response> {
  const now = new Date();
  let token: "ok" | "missing" | "invalid" | string = "missing";
  if (env.GITHUB_DISPATCH_TOKEN) {
    const r = await gh(env, "/actions/workflows?per_page=1");
    token = r.ok ? "ok" : r.status === 401 ? "invalid" : `HTTP ${r.status}`;
  }
  const [status, reels, extras, channels, learning, competitors, longform, posts, buffer] = await Promise.all([siteStatus(env, now), reelsHealth(env, now), extrasHealth(env, now), channelsHealth(env, now), learningHealth(env), competitorsSection(env, now), longformSection(env, now), postAlerts(env, now), bufferSchema()]);
  const alerts = [
    ...posts.alerts.map((a) => a.message),
    ...buffer.problems.map((p) => `Buffer API changed: ${p}`),
    ...(token === "ok" ? [] : [`GitHub dispatch token: ${token}`]),
  ];
  let log: { ts: string; workflow: string; action: string; detail: string | null }[] = [];
  let logError: string | null = null;
  try {
    log = (await env.DB.prepare("SELECT ts, workflow, action, detail FROM dispatch_log ORDER BY id DESC LIMIT 20").all<(typeof log)[number]>()).results;
  } catch (e) {
    logError = `dispatch_log unavailable: ${String(e)}`;
  }
  // "token: ok" only proves the token authenticates; the last dispatch shows it may dispatch.
  const lastDispatch = log.find((r) => r.action === "dispatched" || (r.action === "error" && r.workflow !== "-")) ?? null;
  const body = {
    ok: alerts.length === 0,
    alerts,
    now: now.toISOString(),
    token,
    repo: env.REPO,
    workflows: [...WORKFLOWS, REELS.workflow, EXTRAS.workflow, LEARN.workflow, LONGFORM.workflow],
    lastDispatch,
    site: {
      url: env.SITE_URL,
      rankedAt: status.rankedAt,
      dataAgeMinutes: status.ageMs === null ? null : Math.round(status.ageMs / 60_000),
      error: status.error,
    },
    social: posts.social ?? "social_posts unavailable",
    reels,
    launches: extras.launches,
    story: extras.story,
    channels,
    learning,
    competitors,
    longform,
    buffer: { schema: buffer.error ?? (buffer.problems.length ? "changed" : "ok") },
    recent: logError ?? log,
  };
  return new Response(JSON.stringify(body, null, 2), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      tick(env, new Date(controller.scheduledTime)).catch(async (e) => {
        await logRow(env, new Date(), "-", "error", String((e as Error)?.message ?? e));
      }),
    );
  },
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return health(env);
    return new Response("gitrepos-cron: see /health\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
