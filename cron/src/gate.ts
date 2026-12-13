/**
 * Backup-cron gate for hourly/metadata/daily/social (runs in Actions with Node's built-in TypeScript
 * support, no npm install):  node cron/src/gate.ts <workflow.yml>
 *
 * workflow_dispatch runs (the gitrepos-cron Worker, hide-repo, manual) always proceed. A GitHub
 * `schedule` run proceeds only if the Worker hasn't covered this slot and nothing of this
 * workflow is queued or running. Writes `run=true|false` to $GITHUB_OUTPUT. Any API problem
 * fails open (run=true): the concurrency group still prevents overlapping runs.
 */
import { appendFileSync } from "node:fs";
import { gate, toRunInfo, type Workflow } from "./plan.ts";

async function main(): Promise<void> {
  const wf = process.argv[2] as Workflow;
  const { GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, GH_TOKEN: token, GITHUB_OUTPUT: out } = process.env;
  let decision = { run: true, reason: `event ${event}` };
  if (event === "schedule") {
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=30`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "gitrepos-gate" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { workflow_runs: Parameters<typeof toRunInfo>[0][] };
      // This endpoint already filters by workflow; tag runs so gate() can match them.
      const runs = body.workflow_runs.map((r) => ({ ...toRunInfo(r), workflow: wf }));
      decision = gate(wf, new Date(), runs, Number(runId));
    } catch (e) {
      decision = { run: true, reason: `could not list runs (${String((e as Error).message ?? e)}); running anyway` };
    }
  }
  console.log(`[gate] ${wf}: ${decision.run ? "run" : "skip"} (${decision.reason})`);
  if (out) appendFileSync(out, `run=${decision.run}\n`);
  if (process.env.GITHUB_STEP_SUMMARY && !decision.run) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Backup cron skipped: ${decision.reason}.\n`);
  }
}

void main();
