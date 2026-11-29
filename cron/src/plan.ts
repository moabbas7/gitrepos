/**
 * Scheduling decisions for the gitrepos-cron Worker and the GitHub-cron backup gate.
 * Pure (no I/O, no imports) so it runs in the Worker, in Node's type stripping
 * (`node cron/src/gate.ts` in Actions) and in vitest.
 *
 * Each workflow has fixed UTC "slots". A slot is due until a run of that workflow has been
 * created at or after the slot start (any event, any outcome except cancelled), so a missed
 * Worker tick catches up on the next one and a backup GitHub cron run fills the same slot.
 */

export type Workflow = "hourly.yml" | "metadata.yml" | "daily.yml";

/** Highest priority first: daily and metadata run rarely, hourly gets the next free tick. */
export const WORKFLOWS: readonly Workflow[] = ["daily.yml", "metadata.yml", "hourly.yml"];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Start of the slot that `now` falls in (the latest slot start <= now). */
export function slotStart(wf: Workflow, now: Date): Date {
  const t = now.getTime();
  const dayStart = Math.floor(t / DAY) * DAY;
  let s: number;
  if (wf === "hourly.yml") {
    // Every hour at :05 (GH Archive publishes the previous hour a few minutes after the hour).
    s = Math.floor((t - 5 * MIN) / HOUR) * HOUR + 5 * MIN;
  } else if (wf === "metadata.yml") {
    // 00:40, 06:40, 12:40, 18:40
    s = Math.floor((t - 40 * MIN) / (6 * HOUR)) * 6 * HOUR + 40 * MIN;
  } else {
    // 01:20 daily (after the 00:40 metadata refresh, so star history covers midnight)
    s = dayStart + 80 * MIN;
    if (s > t) s -= DAY;
  }
  return new Date(s);
}

export interface RunInfo {
  id: number;
  workflow: Workflow | string;
  /** queued | in_progress | completed | waiting | requested | pending */
  status: string;
  conclusion: string | null;
  createdAt: string;
  event: string;
  /** display_title; deploy-only runs (hide-repo) are named "… (deploy only)". */
  title?: string;
}

export const isActive = (r: RunInfo) => r.status !== "completed";

/**
 * A run "fills" a slot unless it was cancelled (e.g. superseded in the concurrency queue) or was
 * a deploy-only rebuild (hide-repo), which skips ingest and rank.
 */
const fillsSlot = (r: RunInfo) => r.conclusion !== "cancelled" && !/deploy only/i.test(r.title ?? "");

export interface Decision {
  workflow: Workflow;
  action: "dispatch" | "skip" | "idle";
  reason: string;
  /** Skipped because another run is waiting in the data-branch queue (worth logging). */
  blocked?: boolean;
}

export interface Plan {
  dispatch: Workflow | null;
  decisions: Decision[];
}

export interface PlanOptions {
  /** The site's data is older than the stale threshold (from /status.json). */
  stale?: boolean;
  /** Don't re-dispatch hourly for staleness more often than this. */
  staleRetryMs?: number;
}

/**
 * At most one dispatch per tick. Never dispatches while any data-branch run is waiting behind
 * another: GitHub keeps one pending run per concurrency group and a new one would cancel it.
 */
export function plan(now: Date, runs: readonly RunInfo[], opts: PlanOptions = {}): Plan {
  const ours = runs.filter((r) => (WORKFLOWS as readonly string[]).includes(r.workflow));
  const active = ours.filter(isActive);
  const decisions: Decision[] = [];
  let dispatch: Workflow | null = null;

  for (const wf of WORKFLOWS) {
    const mine = ours.filter((r) => r.workflow === wf);
    const start = slotStart(wf, now).getTime();
    const filled = mine.some((r) => fillsSlot(r) && Date.parse(r.createdAt) >= start);
    const lastCreated = Math.max(0, ...mine.filter(fillsSlot).map((r) => Date.parse(r.createdAt)));
    const staleRetry = wf === "hourly.yml" && !!opts.stale && now.getTime() - lastCreated >= (opts.staleRetryMs ?? 50 * MIN);
    const due = !filled || staleRetry;
    const why = !filled ? `slot ${new Date(start).toISOString().slice(0, 16)}Z not run yet` : "site data is stale";

    if (!due) decisions.push({ workflow: wf, action: "idle", reason: "slot already run" });
    else if (mine.some(isActive)) decisions.push({ workflow: wf, action: "skip", reason: `${why}, but a run is already queued or in progress` });
    else if (active.length >= 2) decisions.push({ workflow: wf, action: "skip", blocked: true, reason: `${why}, but another run is already waiting in the data-branch queue` });
    else if (dispatch) decisions.push({ workflow: wf, action: "skip", reason: `${why}; one dispatch per tick (${dispatch} first)` });
    else {
      dispatch = wf;
      decisions.push({ workflow: wf, action: "dispatch", reason: why });
    }
  }
  return { dispatch, decisions };
}

/**
 * Backup gate for the workflows' own GitHub `schedule` triggers: run only if the Worker hasn't
 * already covered this slot and nothing of this workflow is queued or running.
 */
export function gate(wf: Workflow, now: Date, runs: readonly RunInfo[], selfRunId: number): { run: boolean; reason: string } {
  const others = runs.filter((r) => r.workflow === wf && r.id !== selfRunId);
  const busy = others.find(isActive);
  if (busy) return { run: false, reason: `run ${busy.id} is already ${busy.status}` };
  const start = slotStart(wf, now).getTime();
  const filled = others.find((r) => fillsSlot(r) && Date.parse(r.createdAt) >= start);
  if (filled) return { run: false, reason: `slot ${new Date(start).toISOString().slice(0, 16)}Z already ran (run ${filled.id}, ${filled.event})` };
  return { run: true, reason: "slot not covered yet" };
}

/** GitHub REST run object -> RunInfo. */
export function toRunInfo(r: {
  id: number;
  path?: string;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  event: string;
  display_title?: string;
}): RunInfo {
  return {
    id: r.id,
    workflow: (r.path ?? "").split("/").pop()?.split("@")[0] ?? "",
    status: r.status ?? "queued",
    conclusion: r.conclusion,
    createdAt: r.created_at,
    event: r.event,
    title: r.display_title,
  };
}

export interface SiteStatusResult {
  rankedAt: string | null;
  ageMs: number | null;
  /** Why the status couldn't be read (shown on /health), null when it was. */
  error: string | null;
}

/**
 * Reads the site's /status.json (written by scripts/emit-static.tsx: { rankedAt, builtAt,
 * trackingSince }). Never throws; every failure comes back as `error` so /health can say why.
 */
export async function readSiteStatus(fetchImpl: typeof fetch, siteUrl: string, now: Date, userAgent: string): Promise<SiteStatusResult> {
  const fail = (error: string): SiteStatusResult => ({ rankedAt: null, ageMs: null, error });
  let res: Response;
  try {
    // Cache-busting query: the edge must never hand us an old copy.
    res = await fetchImpl(`${siteUrl.replace(/\/$/, "")}/status.json?t=${now.getTime()}`, {
      headers: { "User-Agent": userAgent, Accept: "application/json" },
      cache: "no-store",
    });
  } catch (e) {
    return fail(`fetch failed: ${String((e as Error)?.message ?? e)}`);
  }
  const body = await res.text().catch(() => "");
  if (!res.ok) return fail(`HTTP ${res.status}: ${body.replace(/\s+/g, " ").slice(0, 120)}`);
  let parsed: { rankedAt?: unknown };
  try {
    parsed = JSON.parse(body) as { rankedAt?: unknown };
  } catch {
    return fail(`not JSON (${res.headers.get("content-type") ?? "no content-type"}): ${body.replace(/\s+/g, " ").slice(0, 120)}`);
  }
  if (typeof parsed.rankedAt !== "string") return fail("status.json has no rankedAt");
  const t = Date.parse(parsed.rankedAt);
  if (!Number.isFinite(t)) return fail(`bad rankedAt: ${parsed.rankedAt}`);
  return { rankedAt: parsed.rankedAt, ageMs: now.getTime() - t, error: null };
}
