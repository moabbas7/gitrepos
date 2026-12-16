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
 *  - Reels: every tick in the 19:30–20:25 UK pickup window, dispatches reels.yml (own concurrency
 *    group, alongside the above) until today's slot is settled in D1 reels_journal.
 *  - 30 min after a live reel's publish time, dispatches reels.yml once more to read it back.
 *  - Alerts: carousels and reels not confirmed sent an hour after their slot, and Buffer schema
 *    changes (checked hourly, no key needed). Each new alert gets one dispatch_log `error` row.
 *  - GET /health: `alerts` first, then token status, site data age, carousel slots, reels status,
 *    recent dispatch log (JSON).
 * Secret: GITHUB_DISPATCH_TOKEN (fine-grained PAT: moabbas7/gitrepos only, Actions read+write).
 */
import reelsConfig from "../../config/reels.json";
import {
  BUFFER_SCHEMA_QUERY,
  bufferSchemaProblems,
  newAlerts,
  plan,
  postNowCheckTimes,
  readSiteStatus,
  REELS,
  reelsAlerts,
  reelsCheckDecision,
  reelsDecision,
  socialHealth,
  toRunInfo,
  ukClock,
  WORKFLOWS,
  type Alert,
  type ReelRow,
  type RunInfo,
  type SiteStatusResult,
  type SocialPostRow,
} from "./plan.ts";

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
    return { problems: bufferSchemaProblems(j.data), error: null };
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

/** Carousel + reel alerts from D1 (an unreadable table is itself an alert). */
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
    alerts.push(...reelsAlerts(now, await reelRows(env, now), REELS_MODE === "live"));
  } catch (e) {
    alerts.push({ kind: "reels", message: `reels_journal unreadable: ${String(e).slice(0, 160)}`, since: null });
  }
  return { social, alerts };
}

/** One dispatch_log row per alert as it becomes due, and an hourly Buffer schema check. */
async function alertTick(env: Env, now: Date, firstTickOfHour: boolean) {
  const { alerts } = await postAlerts(env, now);
  for (const a of newAlerts(now, alerts)) await logRow(env, now, a.kind === "social" ? "social.yml" : REELS.workflow, "error", `ALERT ${a.message}`);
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
 * Whether the current reels mode has nothing left to do: today's slot has a journal row (live,
 * dry-run), or the one draft exists (draft). Throws if D1 can't be read.
 */
async function reelsSettled(env: Env, now: Date): Promise<{ settled: boolean; scheduled: boolean }> {
  const row =
    REELS_MODE === "draft"
      ? await env.DB.prepare("SELECT status FROM reels_journal WHERE mode = 'draft' AND channel_id = ? LIMIT 1").bind(reelsConfig.channel.id).first<{ status: string }>()
      : await env.DB.prepare("SELECT status FROM reels_journal WHERE date_uk = ? AND slot = ? AND mode = ? LIMIT 1").bind(ukClock(now).date, REELS.slot, REELS_MODE).first<{ status: string }>();
  return { settled: !!row, scheduled: REELS_MODE === "live" && row?.status === "SCHEDULED" };
}

async function reelsTick(env: Env, now: Date, runs: readonly RunInfo[]) {
  let st = { settled: false, scheduled: false };
  try {
    st = await reelsSettled(env, now);
  } catch (e) {
    // Journal unreadable (e.g. migration not applied): dispatch anyway; the job's pre-flight says why.
    console.error(`reels_journal unavailable: ${String(e)}`);
  }
  const d = reelsDecision(now, runs, st.settled);
  const c = reelsCheckDecision(now, runs, st.scheduled);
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

/** One-line reels status plus the last few journal rows, for /health. */
async function reelsHealth(env: Env, now: Date) {
  const { date } = ukClock(now);
  const window = `window ${REELS.window.start}–${REELS.window.cutoff} UK, publish ${REELS.time} UK`;
  try {
    const recent = (
      await env.DB.prepare("SELECT folder, mode, status, date_uk, slot, updated_at, note FROM reels_journal ORDER BY updated_at DESC LIMIT 5").all<ReelsJournalRow>()
    ).results.map((r) => ({ ...r, note: r.note ? r.note.slice(0, 160) : null }));
    const today = (
      await env.DB.prepare("SELECT folder, status FROM reels_journal WHERE date_uk = ? AND slot = ? AND mode = ? ORDER BY created_at LIMIT 1")
        .bind(date, REELS.slot, REELS_MODE)
        .first<{ folder: string; status: string }>()
    );
    const state = today ? `${today.status} (${today.folder})` : "no entry yet";
    return { line: `mode ${REELS_MODE} · ${date} ${REELS.slot}: ${state} · ${window}`, recent };
  } catch (e) {
    return { line: `mode ${REELS_MODE} · journal unavailable: ${String(e).slice(0, 120)} · ${window}`, recent: [] };
  }
}

async function health(env: Env): Promise<Response> {
  const now = new Date();
  let token: "ok" | "missing" | "invalid" | string = "missing";
  if (env.GITHUB_DISPATCH_TOKEN) {
    const r = await gh(env, "/actions/workflows?per_page=1");
    token = r.ok ? "ok" : r.status === 401 ? "invalid" : `HTTP ${r.status}`;
  }
  const [status, reels, posts, buffer] = await Promise.all([siteStatus(env, now), reelsHealth(env, now), postAlerts(env, now), bufferSchema()]);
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
    workflows: [...WORKFLOWS, REELS.workflow],
    lastDispatch,
    site: {
      url: env.SITE_URL,
      rankedAt: status.rankedAt,
      dataAgeMinutes: status.ageMs === null ? null : Math.round(status.ageMs / 60_000),
      error: status.error,
    },
    social: posts.social ?? "social_posts unavailable",
    reels,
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
