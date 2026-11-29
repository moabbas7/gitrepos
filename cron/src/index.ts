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
 *  - GET /health: token status, site data age, recent dispatch log (JSON).
 * Secret: GITHUB_DISPATCH_TOKEN (fine-grained PAT: moabbas7/gitrepos only, Actions read+write).
 */
import { plan, toRunInfo, WORKFLOWS, type RunInfo } from "./plan.ts";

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

/** Data age from the site's /status.json (null when it can't be read). */
export async function siteStatus(env: Env, now: Date): Promise<{ rankedAt: string | null; ageMs: number | null }> {
  try {
    const res = await fetch(`${env.SITE_URL}/status.json?t=${now.getTime()}`, { headers: { "User-Agent": UA }, cf: { cacheTtl: 0 } } as RequestInit);
    if (!res.ok) return { rankedAt: null, ageMs: null };
    const s = (await res.json()) as { rankedAt?: string | null };
    const t = s.rankedAt ? Date.parse(s.rankedAt) : NaN;
    return { rankedAt: s.rankedAt ?? null, ageMs: Number.isFinite(t) ? now.getTime() - t : null };
  } catch {
    return { rankedAt: null, ageMs: null };
  }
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
  const stale = status.ageMs !== null && status.ageMs > STALE_AFTER_MS;
  if (stale && firstTickOfHour) {
    await logRow(env, now, "-", "stale", `site data is ${Math.round(status.ageMs! / 60_000)} min old (rankedAt ${status.rankedAt})`);
  }

  const p = plan(now, runs, { stale });
  for (const d of p.decisions) console.log(JSON.stringify({ workflow: d.workflow, action: d.action, reason: d.reason }));
  // Due but blocked by a waiting run: worth a D1 row (rare). Everything else is routine and only
  // goes to Workers Logs.
  for (const d of p.decisions) if (d.action === "skip" && d.blocked) await logRow(env, now, d.workflow, "skipped", d.reason);
  if (!p.dispatch) return;

  const wf = p.dispatch;
  const res = await gh(env, `/actions/workflows/${wf}/dispatches`, { method: "POST", body: JSON.stringify({ ref: env.REF }) });
  const reason = p.decisions.find((d) => d.workflow === wf)?.reason ?? "";
  if (res.status === 204) await logRow(env, now, wf, "dispatched", reason);
  else await logRow(env, now, wf, "error", `dispatch failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

async function health(env: Env): Promise<Response> {
  const now = new Date();
  let token: "ok" | "missing" | "invalid" | string = "missing";
  if (env.GITHUB_DISPATCH_TOKEN) {
    const r = await gh(env, "/actions/workflows?per_page=1");
    token = r.ok ? "ok" : r.status === 401 ? "invalid" : `HTTP ${r.status}`;
  }
  const status = await siteStatus(env, now);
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
    now: now.toISOString(),
    token,
    repo: env.REPO,
    workflows: WORKFLOWS,
    lastDispatch,
    site: { url: env.SITE_URL, rankedAt: status.rankedAt, dataAgeMinutes: status.ageMs === null ? null : Math.round(status.ageMs / 60_000) },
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
