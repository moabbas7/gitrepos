/**
 * Deploy-only site rebuild after the social job generates a post, so the post is on /latest well
 * before its slot (the regular hourly build would also pick it up, but may be up to an hour away).
 * Same path as hide-repo: hourly.yml with deploy=true, deploy_only=true (titled "… (deploy only)",
 * so the cron Worker doesn't count it as the hour's run).
 *
 * Never starts a second rebuild: skips if any hourly run is queued or running (a queued one reads
 * D1 when it starts, so it includes the post). Also skips if a data-branch run is already waiting
 * in the queue: GitHub keeps one pending run per concurrency group, and a new one would cancel it
 * (the rule cron/src/plan.ts follows). Fails closed: if runs can't be listed, nothing is started
 * and the next hourly build publishes the post. Never throws.
 */
import { DATA_WORKFLOWS, isActive, toRunInfo, type RunInfo } from "../../cron/src/plan";

export interface RebuildResult {
  action: "dispatched" | "skipped" | "failed";
  reason: string;
}

/** Pure: whether to dispatch, given the repo's recent runs. */
export function rebuildDecision(runs: readonly RunInfo[]): { dispatch: boolean; reason: string } {
  const active = runs.filter((r) => (DATA_WORKFLOWS as readonly string[]).includes(r.workflow) && isActive(r));
  const hourly = active.find((r) => r.workflow === "hourly.yml");
  if (hourly) return { dispatch: false, reason: `hourly run ${hourly.id} (${hourly.title ?? hourly.event}) is already ${hourly.status}` };
  if (active.length >= 2) return { dispatch: false, reason: "another data-branch run is already waiting in the queue (a new run would cancel it)" };
  return { dispatch: true, reason: active.length ? `queued behind ${active[0].workflow} run ${active[0].id}` : "no rebuild queued or running" };
}

export async function requestDeployOnlyRebuild(opts: {
  repo: string;
  token: string;
  ref: string;
  fetchImpl?: typeof fetch;
}): Promise<RebuildResult> {
  const f = opts.fetchImpl ?? fetch;
  const api = `https://api.github.com/repos/${opts.repo}/actions`;
  const headers = {
    Authorization: `Bearer ${opts.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gitrepos-social",
  };
  try {
    const res = await f(`${api}/runs?per_page=100`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { action: "failed", reason: `could not list runs (HTTP ${res.status}); the next hourly build publishes the post` };
    const body = (await res.json()) as { workflow_runs?: Parameters<typeof toRunInfo>[0][] };
    const d = rebuildDecision((body.workflow_runs ?? []).map(toRunInfo));
    if (!d.dispatch) return { action: "skipped", reason: d.reason };
    const r = await f(`${api}/workflows/hourly.yml/dispatches`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ref: opts.ref, inputs: { deploy: "true", deploy_only: "true" } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { action: "failed", reason: `dispatch failed (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}` };
    return { action: "dispatched", reason: d.reason };
  } catch (e) {
    return { action: "failed", reason: `${(e as Error)?.message ?? e}; the next hourly build publishes the post` };
  }
}
