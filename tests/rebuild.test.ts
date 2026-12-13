/** Deploy-only rebuild after the social job generates a post (jobs/lib/rebuild.ts). */
import { describe, expect, it } from "vitest";
import { rebuildDecision, requestDeployOnlyRebuild } from "../jobs/lib/rebuild";
import type { RunInfo } from "../cron/src/plan";

const run = (id: number, workflow: string, status: string, o: Partial<RunInfo> = {}): RunInfo => ({
  id,
  workflow,
  status,
  conclusion: status === "completed" ? "success" : null,
  createdAt: "2026-12-13T17:00:00Z",
  event: "workflow_dispatch",
  ...o,
});

const rest = (r: RunInfo) => ({
  id: r.id,
  path: `.github/workflows/${r.workflow}`,
  status: r.status,
  conclusion: r.conclusion,
  created_at: r.createdAt,
  event: r.event,
  display_title: r.title,
});

function fakeGitHub(runs: RunInfo[], opts: { listStatus?: number; dispatchStatus?: number } = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("/dispatches")) return new Response(opts.dispatchStatus && opts.dispatchStatus !== 204 ? "nope" : null, { status: opts.dispatchStatus ?? 204 });
    return new Response(JSON.stringify({ workflow_runs: runs.map(rest) }), { status: opts.listStatus ?? 200 });
  }) as typeof fetch;
  return { f, calls, dispatches: () => calls.filter((c) => c.url.includes("/dispatches")) };
}

const req = (f: typeof fetch) => requestDeployOnlyRebuild({ repo: "o/r", token: "t", ref: "main", fetchImpl: f });

describe("rebuildDecision", () => {
  it("dispatches when nothing is queued or running", () => {
    expect(rebuildDecision([run(1, "hourly.yml", "completed"), run(2, "social.yml", "in_progress")]).dispatch).toBe(true);
  });

  it("never starts a second rebuild: any queued or running hourly run blocks it", () => {
    for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
      expect(rebuildDecision([run(1, "hourly.yml", status, { title: "hourly (deploy only)" })]).dispatch).toBe(false);
    }
    expect(rebuildDecision([run(1, "hourly.yml", "in_progress", { event: "schedule" })]).dispatch).toBe(false);
  });

  it("queues behind one running data-branch run, but never cancels a waiting one", () => {
    expect(rebuildDecision([run(1, "daily.yml", "in_progress")])).toMatchObject({ dispatch: true });
    expect(rebuildDecision([run(1, "daily.yml", "in_progress"), run(2, "metadata.yml", "pending")])).toMatchObject({ dispatch: false });
  });
});

describe("requestDeployOnlyRebuild", () => {
  it("dispatches hourly.yml with the hide-repo deploy-only inputs", async () => {
    const gh = fakeGitHub([run(1, "hourly.yml", "completed")]);
    expect(await req(gh.f)).toMatchObject({ action: "dispatched" });
    const [d] = gh.dispatches();
    expect(d.url).toBe("https://api.github.com/repos/o/r/actions/workflows/hourly.yml/dispatches");
    expect(d.init?.method).toBe("POST");
    expect(JSON.parse(String(d.init?.body))).toEqual({ ref: "main", inputs: { deploy: "true", deploy_only: "true" } });
    expect((d.init?.headers as Record<string, string>).Authorization).toBe("Bearer t");
  });

  it("skips when a rebuild is already queued or running", async () => {
    const gh = fakeGitHub([run(1, "hourly.yml", "queued")]);
    expect(await req(gh.f)).toMatchObject({ action: "skipped" });
    expect(gh.dispatches()).toHaveLength(0);
  });

  it("fails closed and never throws when runs can't be listed or the dispatch fails", async () => {
    const list = fakeGitHub([], { listStatus: 500 });
    expect(await req(list.f)).toMatchObject({ action: "failed" });
    expect(list.dispatches()).toHaveLength(0);

    expect(await req(fakeGitHub([], { dispatchStatus: 403 }).f)).toMatchObject({ action: "failed" });
    const boom = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    expect(await req(boom)).toMatchObject({ action: "failed" });
  });
});
