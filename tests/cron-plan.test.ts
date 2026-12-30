import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  bufferSchemaProblems,
  gate,
  newAlerts,
  plan,
  postNowCheckTimes,
  reelsAlerts,
  reelsCheckDecision,
  slotStart,
  SOCIAL_POSTS,
  socialDispatchTimes,
  socialHealth,
  socialSlots,
  toRunInfo,
  type ReelRow,
  type RunInfo,
  type Workflow,
  EXTRAS,
  extrasAlerts,
  extrasDecision,
  type ExtrasPostRow,
  learnAlerts,
  learnDecision,
  learnHealth,
  type LearnReportRow,
} from "../cron/src/plan";

const at = (iso: string) => new Date(iso);
let nextId = 1;
function run(workflow: Workflow, createdAt: string, over: Partial<RunInfo> = {}): RunInfo {
  return { id: nextId++, workflow, status: "completed", conclusion: "success", createdAt, event: "workflow_dispatch", ...over };
}
/** Runs that fill every slot up to `now` except the ones under test. */
const quiet = (now: string): RunInfo[] => [
  run("daily.yml", slotStart("daily.yml", at(now)).toISOString()),
  run("metadata.yml", slotStart("metadata.yml", at(now)).toISOString()),
  run("social.yml", slotStart("social.yml", at(now)).toISOString()),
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
      run("social.yml", slotStart("social.yml", at(now)).toISOString()), // social has its own group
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
    expect(p.decisions.filter((d) => d.action === "skip").map((d) => d.workflow)).toEqual(["metadata.yml", "hourly.yml", "social.yml"]);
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

describe("social.yml (carousels)", () => {
  it("post times match config/social.json", () => {
    const cfg = JSON.parse(readFileSync("config/social.json", "utf8"));
    expect([...SOCIAL_POSTS.daily.times]).toEqual(cfg.daily);
    const num: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    expect([...SOCIAL_POSTS.daily.weekdays]).toEqual(cfg.dailyDays.map((d: string) => num[d]));
    expect(cfg.dailyDays).toEqual(["Mon", "Wed"]);
    expect(SOCIAL_POSTS.weekly.time).toBe(cfg.weekly.time);
    expect(cfg.weekly.weekday).toBe("Fri");
    expect(SOCIAL_POSTS.weekly.weekday).toBe(5);
  });

  it("slots 3 h and 1.5 h before each post and a check run 30 min after, in UK time (GMT and BST)", () => {
    const day = (iso: string) => socialDispatchTimes(at(iso)).map((d) => d.toISOString()).filter((t) => t.startsWith(iso.slice(0, 10)));
    // Monday 14 Dec 2026, GMT: 06:21 UK only
    expect(day("2026-12-14T12:00:00Z")).toEqual(["2026-12-14T03:21:00.000Z", "2026-12-14T04:51:00.000Z", "2026-12-14T06:51:00.000Z"]);
    // Friday 18 Dec: only the 10:41 recap (no themed carousel on Fridays)
    expect(day("2026-12-18T12:00:00Z")).toEqual(["2026-12-18T07:41:00.000Z", "2026-12-18T09:11:00.000Z", "2026-12-18T11:11:00.000Z"]);
    // Tuesday, Thursday, Saturday, Sunday: no carousel at all
    for (const d of ["2026-12-15", "2026-12-17", "2026-12-19", "2026-12-20"]) expect(day(`${d}T12:00:00Z`)).toEqual([]);
    // Wednesday 15 Jul 2026, BST: one hour earlier in UTC
    expect(day("2026-07-15T12:00:00Z")).toEqual(["2026-07-15T02:21:00.000Z", "2026-07-15T03:51:00.000Z", "2026-07-15T05:51:00.000Z"]);
    expect(slotStart("social.yml", at("2026-12-14T04:00:00Z")).toISOString()).toBe("2026-12-14T03:21:00.000Z");
    // Monday before the first run: the last one was Friday's recap check.
    expect(slotStart("social.yml", at("2026-12-14T02:00:00Z")).toISOString()).toBe("2026-12-11T11:11:00.000Z");
    expect(slotStart("social.yml", at("2026-12-15T12:00:00Z")).toISOString()).toBe("2026-12-14T06:51:00.000Z");
    // No evening slot any more: after the 06:51 check run, nothing until the next day.
    expect(slotStart("social.yml", at("2026-12-14T20:00:00Z")).toISOString()).toBe("2026-12-14T06:51:00.000Z");
  });

  it("is dispatched last, and not held back by the data-branch queue", () => {
    const now = "2026-12-14T03:30:00Z";
    const base = quiet(now).filter((r) => r.workflow !== "social.yml");
    const waiting = [
      ...base,
      run("hourly.yml", "2026-12-14T03:05:00Z", { status: "in_progress" }),
      run("metadata.yml", "2026-12-14T03:06:00Z", { status: "queued" }),
    ];
    const p = plan(at(now), waiting);
    expect(p.dispatch).toBe("social.yml");
    // ...but it never runs twice at once, and waits its turn behind a due data workflow.
    expect(plan(at(now), [...waiting, run("social.yml", "2026-12-14T03:00:00Z", { status: "in_progress" })]).dispatch).toBeNull();
    expect(plan(at(now), base).dispatch).toBe("hourly.yml");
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

// ---------------------------------------------------------------------------
// Alerts (/health): missed posts must not be silent
// ---------------------------------------------------------------------------

describe("carousel alerts", () => {
  const row = (id: string, status: string, error: string | null = null) => ({ id, slot_at: "", status, error });

  it("names slots with the social_posts ids", () => {
    expect(socialSlots(at("2026-12-18T12:00:00Z"), 4, 0).map((s) => [s.id, s.at.toISOString()])).toEqual([
      ["daily-2026-12-14-0621", "2026-12-14T06:21:00.000Z"],
      ["daily-2026-12-16-0621", "2026-12-16T06:21:00.000Z"],
      ["weekly-2026-12-18", "2026-12-18T10:41:00.000Z"],
    ]);
  });

  it("is quiet when every slot was confirmed sent (or skipped on purpose)", () => {
    const h = socialHealth(at("2026-12-16T09:00:00Z"), [
      row("daily-2026-12-14-0621", "skipped", "skip-post: holiday"),
      { ...row("daily-2026-12-16-0621", "published"), meta: JSON.stringify({ links: { ig: "https://instagram.com/p/x" } }) },
    ]);
    expect(h.ok).toBe(true);
    expect(h.slots.at(-2)).toMatchObject({ id: "daily-2026-12-16-0621", status: "published", links: ["https://instagram.com/p/x"] });
    // Thursday has no carousel: the next one is Friday's recap.
    expect(h.slots.at(-1)).toMatchObject({ id: "weekly-2026-12-18", status: "upcoming" });
  });

  it("flags this week's failure: missed with Buffer's reason, an unconfirmed push, a slot never generated", () => {
    const h = socialHealth(at("2026-12-17T12:00:00Z"), [row("daily-2026-12-16-0621", "missed", 'Buffer schema changed: ImageAssetInput has no "url"')]);
    expect(h.ok).toBe(false);
    expect(h.alerts.map((a) => a.message)).toEqual(['carousel daily-2026-12-16-0621 (2026-12-16T06:21Z): missed: Buffer schema changed: ImageAssetInput has no "url"']);
    expect(socialHealth(at("2026-12-17T12:00:00Z"), [row("daily-2026-12-16-0621", "pushed")]).alerts.map((a) => a.message)).toEqual([
      "carousel daily-2026-12-16-0621 (2026-12-16T06:21Z): pushed but not confirmed sent by Buffer",
    ]);
    expect(socialHealth(at("2026-12-18T12:00:00Z"), [row("daily-2026-12-16-0621", "published")]).alerts.map((a) => a.message)).toEqual([
      "carousel weekly-2026-12-18 (2026-12-18T10:41Z): no post was generated (did social.yml run?)",
    ]);
    // No carousel is expected on Tuesday or Thursday.
    expect(socialHealth(at("2026-12-15T12:00:00Z"), [row("daily-2026-12-14-0621", "published")]).ok).toBe(true);
    // Older than 48 h: no longer an alert.
    expect(socialHealth(at("2026-12-21T07:30:00Z"), [row("weekly-2026-12-18", "missed"), row("daily-2026-12-21-0621", "published")]).ok).toBe(true);
  });

  it("waits an hour after the slot before alerting, then logs each alert once", () => {
    const rows = [row("daily-2026-12-15-0621", "published")];
    expect(socialHealth(at("2026-12-16T07:20:00Z"), [...rows, row("daily-2026-12-16-0621", "pushed")]).ok).toBe(true);
    const h = socialHealth(at("2026-12-16T07:30:00Z"), [...rows, row("daily-2026-12-16-0621", "pushed")]);
    expect(h.ok).toBe(false);
    expect(newAlerts(at("2026-12-16T07:30:00Z"), h.alerts)).toHaveLength(1);
    expect(newAlerts(at("2026-12-16T07:40:00Z"), h.alerts)).toHaveLength(0);
  });
});

describe("post-now carousels (social.yml mode post-now)", () => {
  const meta = JSON.stringify({ postNow: { dueAt: "2026-12-16T12:11:00.000Z", originalSlotAt: "2026-12-16T06:21:00.000Z" } });
  const pushed = { id: "daily-2026-12-16-0621", slot_at: "2026-12-16T12:11:00.000Z", status: "pushed", error: null, meta };
  const prev = { id: "daily-2026-12-15-0621", slot_at: "2026-12-15T06:21:00.000Z", status: "published", error: null };

  it("dispatches the check run 30 min after the new dueAt, once", () => {
    const checks = postNowCheckTimes([prev, pushed]);
    expect(checks.map((d) => d.toISOString())).toEqual(["2026-12-16T12:41:00.000Z"]);
    const now = "2026-12-16T12:45:00Z";
    const runs = [...quiet(now).filter((r) => r.workflow !== "social.yml"), run("hourly.yml", "2026-12-16T12:05:00Z"), run("social.yml", "2026-12-16T12:00:00Z")];
    expect(plan(at(now), runs).dispatch).toBeNull(); // without it: nothing until tomorrow
    expect(plan(at(now), runs, { socialChecks: checks }).dispatch).toBe("social.yml");
    expect(plan(at(now), [...runs, run("social.yml", "2026-12-16T12:42:00Z")], { socialChecks: checks }).dispatch).toBeNull();
    // Once confirmed (published), no more extra check runs.
    expect(postNowCheckTimes([{ ...pushed, status: "published" }])).toEqual([]);
  });

  it("/health counts it from the new dueAt, not 06:21", () => {
    const failed = { ...pushed, slot_at: "2026-12-16T06:21:00.000Z", status: "failed", error: "Buffer said no", meta: null };
    expect(socialHealth(at("2026-12-16T12:00:00Z"), [prev, failed]).ok).toBe(false);
    const before = socialHealth(at("2026-12-16T13:05:00Z"), [prev, pushed]);
    expect(before.ok).toBe(true); // within an hour of 12:11
    expect(before.slots.find((s) => s.id === pushed.id)).toMatchObject({ at: "2026-12-16T12:11:00.000Z", status: "pushed" });
    expect(socialHealth(at("2026-12-16T13:20:00Z"), [prev, pushed]).alerts.map((a) => a.message)).toEqual([
      "carousel daily-2026-12-16-0621 (2026-12-16T12:11Z): pushed but not confirmed sent by Buffer",
    ]);
    expect(socialHealth(at("2026-12-16T13:20:00Z"), [prev, { ...pushed, status: "published" }]).ok).toBe(true);
  });
});

describe("reel alerts", () => {
  const reel = (over: Partial<ReelRow>): ReelRow => ({ folder: "gitrepos_insta_001", date_uk: "2026-12-15", slot: "evening", slot_at: "2026-12-15T20:42:00.000Z", status: "PUBLISHED", note: null, ...over });

  it("is quiet for a published reel, flags errors and unconfirmed or missing reels", () => {
    const now = at("2026-12-15T22:00:00Z");
    expect(reelsAlerts(now, [reel({})], true)).toEqual([]);
    expect(reelsAlerts(now, [reel({})], false)).toEqual([]);
    expect(reelsAlerts(now, [reel({ status: "ERROR", note: "Buffer reports a publishing error: token expired" })], true)[0].message).toMatch(/ERROR: Buffer reports a publishing error: token expired/);
    expect(reelsAlerts(now, [reel({ status: "SCHEDULED" })], true)[0].message).toMatch(/not confirmed sent by Buffer 78 min/);
    expect(reelsAlerts(at("2026-12-15T21:30:00Z"), [reel({ status: "SCHEDULED" })], true)).toEqual([]);
    expect(reelsAlerts(now, [], true).map((a) => a.message)).toEqual(["reel 2026-12-15 evening: nothing recorded by the 20:25 UK cutoff (did reels.yml run?)"]);
    // Before today's cutoff, yesterday's slot is the one that must exist.
    expect(reelsAlerts(at("2026-12-16T09:00:00Z"), [reel({})], true)).toEqual([]);
  });

  it("dispatches reels.yml once, 30 min after a scheduled reel's publish time", () => {
    const r = (createdAt: string): RunInfo => ({ id: 7, workflow: "reels.yml", status: "completed", conclusion: "success", createdAt, event: "workflow_dispatch" });
    expect(reelsCheckDecision(at("2026-12-15T21:10:00Z"), [], true).dispatch).toBe(false);
    expect(reelsCheckDecision(at("2026-12-15T21:20:00Z"), [], true).dispatch).toBe(true);
    expect(reelsCheckDecision(at("2026-12-15T21:20:00Z"), [], false).dispatch).toBe(false);
    expect(reelsCheckDecision(at("2026-12-15T21:30:00Z"), [r("2026-12-15T21:20:05Z")], true).dispatch).toBe(false);
    expect(reelsCheckDecision(at("2026-12-15T21:30:00Z"), [r("2026-12-15T20:20:05Z")], true).dispatch).toBe(true);
    expect(reelsCheckDecision(at("2026-12-15T21:50:00Z"), [], true).dispatch).toBe(false);
    // Morning reel (Tuesday): read back at 06:51.
    expect(reelsCheckDecision(at("2026-12-15T06:51:00Z"), [], true)).toMatchObject({ dispatch: true, reason: expect.stringMatching(/^morning reel check/) });
    expect(reelsCheckDecision(at("2026-12-16T06:51:00Z"), [], true).dispatch).toBe(false); // Wednesday: no morning reel
  });

  it("the morning slot: a missing row alerts only once reels.yml was dispatched for it, and only on its days", () => {
    const morning = (over: Partial<ReelRow> = {}) => reel({ folder: "gitrepos_insta_002", slot: "morning", slot_at: "2026-12-15T06:21:00.000Z", ...over });
    const started = { evening: 0, morning: Date.parse("2026-12-10T04:05:00Z") };
    const tue = at("2026-12-15T12:00:00Z");
    // Not started yet (just deployed): no alert for a morning that never ran.
    expect(reelsAlerts(tue, [reel({ date_uk: "2026-12-14", slot_at: "2026-12-14T20:42:00.000Z" })], true).map((a) => a.message)).toEqual([]);
    expect(reelsAlerts(tue, [reel({ date_uk: "2026-12-14", slot_at: "2026-12-14T20:42:00.000Z" })], true, started).map((a) => a.message)).toEqual([
      "reel 2026-12-15 morning: nothing recorded by the 06:05 UK cutoff (did reels.yml run?)",
    ]);
    expect(reelsAlerts(tue, [reel({ date_uk: "2026-12-14", slot_at: "2026-12-14T20:42:00.000Z" }), morning()], true, started)).toEqual([]);
    // A skipped morning (nothing READY by 06:05) is shown with its reason.
    expect(reelsAlerts(tue, [reel({ date_uk: "2026-12-14", slot_at: "2026-12-14T20:42:00.000Z" }), morning({ status: "SKIPPED", note: "no READY row by the 06:05 cutoff" })], true, started)[0].message).toBe(
      "reel gitrepos_insta_002 (2026-12-15 morning): SKIPPED: no READY row by the 06:05 cutoff",
    );
    // Wednesday has no morning reel of its own: Tuesday's is the one that must exist.
    const wed = at("2026-12-16T22:00:00Z");
    const wedEvening = reel({ date_uk: "2026-12-16", slot_at: "2026-12-16T20:42:00.000Z" });
    expect(reelsAlerts(wed, [wedEvening, morning()], true, started)).toEqual([]);
    expect(reelsAlerts(wed, [wedEvening], true, started).map((a) => a.message)).toEqual(["reel 2026-12-15 morning: nothing recorded by the 06:05 UK cutoff (did reels.yml run?)"]);
  });
});

describe("extras.yml (launch posts and the promo Story)", () => {
  const ran = (createdAt: string, over: Partial<RunInfo> = {}): RunInfo => ({ id: 9, workflow: "extras.yml", status: "completed", conclusion: "success", createdAt, event: "workflow_dispatch", ...over });
  const post = (over: Partial<ExtrasPostRow>): ExtrasPostRow => ({ id: "story-2026-12-22", slot_at: "2026-12-22T12:00:00.000Z", status: "SCHEDULED", note: null, link: null, updated_at: "2026-12-22T08:05:00.000Z", ...over });
  const go = (iso: string, runs: RunInfo[] = [], live: ExtrasPostRow[] = []) => extrasDecision(at(iso), runs, live).dispatch;

  it("dispatches for the Story time in config/story.json", () => {
    const story = JSON.parse(readFileSync("config/story.json", "utf8"));
    expect(EXTRAS.storyTime).toBe(story.time);
  });

  it("runs once an hour, 08:00–20:00 UK (GMT and BST)", () => {
    expect(go("2026-12-22T07:50:00Z")).toBe(false);
    expect(go("2026-12-22T08:00:00Z")).toBe(true);
    expect(go("2026-12-22T08:10:00Z", [ran("2026-12-22T08:00:05Z")])).toBe(false);
    expect(go("2026-12-22T08:10:00Z", [ran("2026-12-22T08:00:05Z", { conclusion: "cancelled" })])).toBe(true);
    expect(go("2026-12-22T09:00:00Z", [ran("2026-12-22T08:00:05Z")])).toBe(true);
    expect(go("2026-12-22T09:00:00Z", [ran("2026-12-22T08:50:05Z", { status: "in_progress", conclusion: null })])).toBe(false);
    expect(go("2026-12-22T20:00:00Z")).toBe(true);
    expect(go("2026-12-22T21:00:00Z")).toBe(false);
    expect(go("2026-07-14T07:00:00Z")).toBe(true); // 08:00 BST
    expect(go("2026-07-14T06:50:00Z")).toBe(false);
  });

  it("reads a live post back once, 30 min after its time", () => {
    const noon = [ran("2026-12-22T12:00:05Z")];
    expect(go("2026-12-22T12:20:00Z", noon, [post({})])).toBe(false);
    expect(go("2026-12-22T12:30:00Z", noon, [post({})])).toBe(true);
    expect(go("2026-12-22T12:40:00Z", [...noon, ran("2026-12-22T12:30:05Z")], [post({})])).toBe(false);
    expect(go("2026-12-22T12:30:00Z", noon, [post({ status: "PUBLISHED" })])).toBe(false);
  });

  it("alerts on live problems only", () => {
    const base = { launches: [], stories: [], lastCheck: { at: "2026-12-22T12:00:00Z", status: "success", result: "no new launch", sources: {} }, launchesLive: true, storyLive: true };
    const msgs = (iso: string, o: Partial<Parameters<typeof extrasAlerts>[1]>) => extrasAlerts(at(iso), { ...base, ...o }).map((a) => a.message);
    const now = "2026-12-22T13:30:00Z";
    expect(msgs(now, { stories: [post({ status: "PUBLISHED" })] })).toEqual([]);
    expect(msgs("2026-12-22T12:40:00Z", { stories: [post({})] })).toEqual([]);
    expect(msgs(now, { stories: [post({})] })[0]).toMatch(/not confirmed sent/);
    expect(msgs(now, { stories: [post({ status: "NEEDS_REVIEW", note: "not automatic publishing" })] })[0]).toMatch(/NEEDS_REVIEW: not automatic/);
    expect(msgs("2026-12-22T09:30:00Z", { stories: [post({ status: "FAILED" })] })).toEqual([]); // retried before noon
    expect(msgs(now, { stories: [post({ status: "FAILED", note: "timeout" })] })[0]).toMatch(/did not go out: timeout/);
    expect(msgs(now, { stories: [post({ id: "story-2026-12-21", slot_at: "2026-12-21T12:00:00.000Z", status: "PUBLISHED" })] })[0]).toMatch(/nothing was prepared/);
    expect(msgs(now, {})).toEqual([]); // just switched to live
    expect(msgs(now, { launches: [post({ id: "launch-x", status: "CHECK" })] })[0]).toMatch(/launch post launch-x: CHECK/);
    expect(msgs("2026-12-22T15:30:00Z", {})[0]).toMatch(/launch check: last ran/);
    expect(msgs(now, { lastCheck: { ...base.lastCheck, status: "failed" } })[0]).toMatch(/launch check failed/);
    expect(msgs(now, { stories: [post({ status: "ERROR" })], lastCheck: null, launchesLive: false, storyLive: false })).toEqual([]);
  });
});

describe("learn.yml (auto-learn loop)", () => {
  const ran = (createdAt: string, over: Partial<RunInfo> = {}) => run("learn.yml" as Workflow, createdAt, over);
  const report = (day: string, over: Partial<LearnReportRow> = {}): LearnReportRow => ({ day, status: "ok", public: "{}", updated_at: `${day}T02:05:00.000Z`, ...over });
  const go = (iso: string, runs: RunInfo[] = [], last: LearnReportRow | null = null) => learnDecision(at(iso), runs, last).dispatch;

  it("starts at 02:00 UK time in GMT and BST, also on the days the clocks change", () => {
    const first = (day: string) => {
      for (let m = 0; m < 24 * 60; m += 10) {
        const t = new Date(Date.parse(`${day}T00:00:00Z`) + m * 60_000);
        if (learnDecision(t, [], null).dispatch) return t.toISOString().slice(11, 16);
      }
    };
    expect(first("2027-01-15")).toBe("02:00");
    expect(first("2027-07-15")).toBe("01:00");
    expect(first("2027-03-28")).toBe("01:00"); // 01:00 GMT becomes 02:00 BST
    expect(first("2027-10-31")).toBe("02:00"); // 02:00 BST becomes 01:00 GMT, so an hour later
  });

  it("once a day; retried hourly without a report, 3 times at most, never from 05:00", () => {
    expect(go("2027-01-15T02:10:00Z", [], report("2027-01-14"))).toBe(true);
    expect(go("2027-01-15T02:10:00Z", [], report("2027-01-15"))).toBe(false);
    expect(go("2027-01-15T02:10:00Z", [], report("2027-01-15", { status: "partial" }))).toBe(false);
    const one = ran("2027-01-15T02:00:05Z");
    expect(go("2027-01-15T02:10:00Z", [one])).toBe(false);
    expect(go("2027-01-15T03:10:00Z", [one])).toBe(true);
    expect(go("2027-01-15T03:10:00Z", [one], report("2027-01-15", { status: "failed" }))).toBe(true);
    expect(go("2027-01-15T03:10:00Z", [ran("2027-01-15T02:00:05Z", { status: "in_progress", conclusion: null })])).toBe(false);
    const three = ["02:00", "03:10", "04:20"].map((t) => ran(`2027-01-15T${t}:05Z`));
    expect(go("2027-01-15T04:50:00Z", [three[0], ran("2027-01-15T02:01:05Z"), ran("2027-01-15T02:02:05Z")])).toBe(false);
    expect(go("2027-01-15T04:20:00Z", three.slice(0, 2))).toBe(true);
    expect(go("2027-01-15T05:00:00Z")).toBe(false);
    expect(go("2027-01-15T02:00:00Z", [ran("2027-01-14T15:00:00Z")])).toBe(true); // yesterday's test by hand
  });

  it("alerts on a night without a report and on the report's problems", () => {
    const msgs = (iso: string, last: LearnReportRow | null, started = true) => learnAlerts(at(iso), last, started).map((a) => a.message);
    expect(msgs("2027-01-15T12:00:00Z", null, false)).toEqual([]); // just deployed
    expect(msgs("2027-01-15T12:00:00Z", null)[0]).toMatch(/2027-01-15: no report/);
    expect(msgs("2027-01-15T03:00:00Z", report("2027-01-14"))).toEqual([]);
    expect(msgs("2027-01-15T05:00:00Z", report("2027-01-14"))[0]).toMatch(/2027-01-15: no report/);
    const bad = report("2027-01-15", { status: "partial", public: JSON.stringify({ problems: ["tiktok metrics missing"], briefSheet: "gave up" }) });
    expect(msgs("2027-01-15T12:00:00Z", bad)).toEqual(["learning 2027-01-15: tiktok metrics missing"]);
    expect(newAlerts(at("2027-01-15T02:10:00Z"), learnAlerts(at("2027-01-15T02:10:00Z"), bad, true))).toHaveLength(1);
    expect(msgs("2027-01-15T12:00:00Z", report("2027-01-15", { status: "failed", public: "not json" }))).toEqual(["learning 2027-01-15: failed"]);
    expect(learnHealth(bad, "on")).toMatchObject({ switch: "on", status: "partial", briefSheet: "gave up" });
    expect(learnHealth(null, "off")).toEqual({ switch: "off", lastRun: "not run yet" });
  });
});

describe("Buffer schema check", () => {
  const fields = (...n: string[]) => ({ inputFields: n.map((name) => ({ name, defaultValue: null, type: { kind: "SCALAR" } })) });
  const today = {
    CreatePostInput: fields("text", "channelId", "mode", "dueAt", "assets", "schedulingType", "metadata", "needsApproval", "saveToDraft"),
    ImageAssetInput: fields("id", "metadata"),
    VideoAssetInput: fields("id"),
    SchedulingType: { enumValues: [{ name: "automatic" }, { name: "notification" }] },
  };

  it("passes today's schema and catches the change that broke carousels", () => {
    expect(bufferSchemaProblems(today)).toEqual([]);
    expect(bufferSchemaProblems({ ...today, ImageAssetInput: fields("url", "metadata") })).toEqual(['ImageAssetInput has no "id" (carousel images)']);
    const required = structuredClone(today);
    required.CreatePostInput.inputFields.push({ name: "organizationId", defaultValue: null, type: { kind: "NON_NULL" } });
    expect(bufferSchemaProblems(required)).toEqual(['CreatePostInput now requires "organizationId"']);
    expect(bufferSchemaProblems(null)).toHaveLength(9);
  });
});
