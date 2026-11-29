import { describe, expect, it } from "vitest";
import { gate, plan, slotStart, toRunInfo, type RunInfo, type Workflow } from "../cron/src/plan";

const at = (iso: string) => new Date(iso);
let nextId = 1;
function run(workflow: Workflow, createdAt: string, over: Partial<RunInfo> = {}): RunInfo {
  return { id: nextId++, workflow, status: "completed", conclusion: "success", createdAt, event: "workflow_dispatch", ...over };
}
/** Runs that fill every slot up to `now` except the ones under test. */
const quiet = (now: string): RunInfo[] => [
  run("daily.yml", slotStart("daily.yml", at(now)).toISOString()),
  run("metadata.yml", slotStart("metadata.yml", at(now)).toISOString()),
];

describe("slots", () => {
  it("hourly at :05", () => {
    expect(slotStart("hourly.yml", at("2026-11-29T14:04:00Z")).toISOString()).toBe("2026-11-29T13:05:00.000Z");
    expect(slotStart("hourly.yml", at("2026-11-29T14:05:00Z")).toISOString()).toBe("2026-11-29T14:05:00.000Z");
    expect(slotStart("hourly.yml", at("2026-11-29T00:01:00Z")).toISOString()).toBe("2026-11-28T23:05:00.000Z");
  });
  it("metadata at 00:40 / 06:40 / 12:40 / 18:40", () => {
    expect(slotStart("metadata.yml", at("2026-11-29T06:39:00Z")).toISOString()).toBe("2026-11-29T00:40:00.000Z");
    expect(slotStart("metadata.yml", at("2026-11-29T06:40:00Z")).toISOString()).toBe("2026-11-29T06:40:00.000Z");
    expect(slotStart("metadata.yml", at("2026-11-29T00:10:00Z")).toISOString()).toBe("2026-11-28T18:40:00.000Z");
  });
  it("daily at 01:20", () => {
    expect(slotStart("daily.yml", at("2026-11-29T01:19:00Z")).toISOString()).toBe("2026-11-28T01:20:00.000Z");
    expect(slotStart("daily.yml", at("2026-11-29T23:00:00Z")).toISOString()).toBe("2026-11-29T01:20:00.000Z");
  });
});

describe("plan (Worker tick)", () => {
  it("dispatches hourly once per slot", () => {
    const now = "2026-11-29T14:10:00Z";
    expect(plan(at(now), quiet(now)).dispatch).toBe("hourly.yml");
    const done = [...quiet(now), run("hourly.yml", "2026-11-29T14:10:02Z", { status: "in_progress", conclusion: null })];
    const p = plan(at("2026-11-29T14:20:00Z"), done);
    expect(p.dispatch).toBeNull();
    expect(p.decisions.find((d) => d.workflow === "hourly.yml")?.action).toBe("idle");
  });

  it("catches up a missed slot on the next tick", () => {
    const now = "2026-11-29T14:50:00Z"; // ticks at :10–:40 failed
    expect(plan(at(now), [...quiet(now), run("hourly.yml", "2026-11-29T13:10:00Z")]).dispatch).toBe("hourly.yml");
  });

  it("a backup GitHub cron run or a failed run fills the slot; a cancelled or deploy-only run doesn't", () => {
    const now = "2026-11-29T15:00:00Z";
    const base = quiet(now);
    expect(plan(at(now), [...base, run("hourly.yml", "2026-11-29T14:47:00Z", { event: "schedule" })]).dispatch).toBeNull();
    expect(plan(at(now), [...base, run("hourly.yml", "2026-11-29T14:12:00Z", { conclusion: "failure" })]).dispatch).toBeNull();
    expect(plan(at(now), [...base, run("hourly.yml", "2026-11-29T14:12:00Z", { conclusion: "cancelled" })]).dispatch).toBe("hourly.yml");
    expect(plan(at(now), [...base, run("hourly.yml", "2026-11-29T14:30:00Z", { title: "hourly (deploy only)" })]).dispatch).toBe("hourly.yml");
  });

  it("skips a workflow that is already queued or running", () => {
    const now = "2026-11-29T15:10:00Z";
    const p = plan(at(now), [...quiet(now), run("hourly.yml", "2026-11-29T14:59:00Z", { status: "queued", conclusion: null })]);
    expect(p.dispatch).toBeNull();
    expect(p.decisions.find((d) => d.workflow === "hourly.yml")).toMatchObject({ action: "skip", reason: expect.stringContaining("already queued") });
  });

  it("never dispatches while another run waits in the data-branch queue", () => {
    const now = "2026-11-29T01:30:00Z";
    const runs = [
      run("hourly.yml", "2026-11-29T01:10:00Z", { status: "in_progress", conclusion: null }),
      run("metadata.yml", "2026-11-29T00:50:00Z", { status: "in_progress", conclusion: null }),
    ];
    const p = plan(at(now), runs);
    expect(p.dispatch).toBeNull();
    expect(p.decisions.find((d) => d.workflow === "daily.yml")?.reason).toContain("waiting in the data-branch queue");
  });

  it("dispatches into a running queue (one pending run is fine)", () => {
    const now = "2026-11-29T01:30:00Z";
    const runs = [run("hourly.yml", "2026-11-29T01:10:00Z", { status: "in_progress", conclusion: null }), run("metadata.yml", "2026-11-29T00:41:00Z")];
    expect(plan(at(now), runs).dispatch).toBe("daily.yml");
  });

  it("one dispatch per tick, daily before metadata before hourly", () => {
    const now = "2026-11-29T06:50:00Z";
    const p = plan(at(now), []);
    expect(p.dispatch).toBe("daily.yml");
    expect(p.decisions.filter((d) => d.action === "skip").map((d) => d.workflow)).toEqual(["metadata.yml", "hourly.yml"]);
  });

  it("stale site data re-dispatches hourly mid-slot, at most every 50 min", () => {
    const now = "2026-11-29T15:40:00Z";
    const filled = [...quiet(now), run("hourly.yml", "2026-11-29T15:10:00Z", { conclusion: "failure" })];
    expect(plan(at(now), filled, { stale: true }).dispatch).toBeNull(); // 30 min since the last try
    const older = [...quiet(now), run("hourly.yml", "2026-11-29T14:45:00Z", { conclusion: "failure" })];
    expect(plan(at("2026-11-29T14:59:00Z"), older, { stale: true }).dispatch).toBeNull(); // 14 min
    expect(plan(at("2026-11-29T15:04:00Z"), [...quiet("2026-11-29T15:04:00Z"), run("hourly.yml", "2026-11-29T14:10:00Z")], { stale: true }).dispatch).toBe("hourly.yml");
    expect(plan(at(now), filled, { stale: false }).dispatch).toBeNull();
  });

  it("ignores other workflows (ci, keepalive, hide-repo)", () => {
    const now = "2026-11-29T14:10:00Z";
    const other = [run("ci.yml" as Workflow, "2026-11-29T14:00:00Z", { status: "in_progress" }), run("ci.yml" as Workflow, "2026-11-29T14:01:00Z", { status: "queued" })];
    expect(plan(at(now), [...quiet(now), ...other]).dispatch).toBe("hourly.yml");
  });
});

describe("gate (backup GitHub cron)", () => {
  it("skips when the Worker already ran this slot", () => {
    const g = gate("hourly.yml", at("2026-11-29T14:47:00Z"), [run("hourly.yml", "2026-11-29T14:10:00Z", { id: 1 })], 99);
    expect(g).toMatchObject({ run: false, reason: expect.stringContaining("already ran") });
  });
  it("skips when another run is queued or in progress", () => {
    expect(gate("hourly.yml", at("2026-11-29T14:47:00Z"), [run("hourly.yml", "2026-11-29T13:50:00Z", { id: 1, status: "in_progress" })], 99).run).toBe(false);
  });
  it("runs when the slot is uncovered (Worker down), ignoring itself", () => {
    const self = run("hourly.yml", "2026-11-29T14:47:00Z", { id: 99, status: "in_progress", event: "schedule" });
    expect(gate("hourly.yml", at("2026-11-29T14:47:30Z"), [self, run("hourly.yml", "2026-11-29T13:10:00Z", { id: 1 })], 99).run).toBe(true);
  });
});

it("maps GitHub run objects", () => {
  expect(
    toRunInfo({ id: 5, path: ".github/workflows/hourly.yml", status: "queued", conclusion: null, created_at: "t", event: "schedule", display_title: "x" }),
  ).toEqual({ id: 5, workflow: "hourly.yml", status: "queued", conclusion: null, createdAt: "t", event: "schedule", title: "x" });
});
