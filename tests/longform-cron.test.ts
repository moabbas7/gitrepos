/** The Worker's part of the long-form video: when it starts longform.yml, its alerts and its /health section. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { LONGFORM as CONFIG } from "@/lib/longform/config";
import { claimVideo, updateVideo } from "@/lib/longform/store";
import worker, { tick, type Env } from "../cron/src/index";
import { LONGFORM, longformAlerts, longformDecision, longformHealth, newAlerts, type LongformRow, type LongformTeaserRow, type RunInfo } from "../cron/src/plan";

// The real file with a fixed mode, so these tests don't depend on the mode it is set to.
vi.mock("@/config/longform.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "private" } }));
// The Worker's other switches at fixed modes, never the real files'.
vi.mock("@/config/reels.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "dry-run" } }));
vi.mock("@/config/launches.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "dry-run" } }));
vi.mock("@/config/story.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "dry-run" } }));

const run = (at: string, o: Partial<RunInfo> = {}): RunInfo => ({ id: 1, workflow: "longform.yml", status: "completed", conclusion: "success", createdAt: at, event: "workflow_dispatch", ...o });
const row = (o: Partial<LongformRow> = {}): LongformRow => ({
  id: "longform-2027-01-03", mode: "live", week: "2027-01-03", publish_at: "2027-01-03T17:00:00.000Z", status: "UPLOADED", variant: "best-agents", title: "T", youtube_id: "abcdefghijk", privacy: "private", processing: "succeeded", duration_sec: 630, thumbnail: "set", problem: null, note: null, attempts: 1, updated_at: "2027-01-02T11:00:00.000Z", ...o,
});
const teaser = (o: Partial<LongformTeaserRow> = {}): LongformTeaserRow => ({ video_id: "longform-2027-01-03", channel: "instagram", slot_at: "2027-01-03T17:30:00.000Z", status: "SCHEDULED", link: null, note: null, updated_at: "2027-01-03T17:05:00.000Z", ...o });
const decide = (iso: string, o: { runs?: RunInfo[]; mode?: string; rows?: LongformRow[]; teasers?: LongformTeaserRow[] } = {}) => longformDecision(new Date(iso), o.runs ?? [], o.mode ?? "live", o.rows ?? [], o.teasers ?? []);

describe("when longform.yml is started", () => {
  it("uses the times of config/longform.json", () => {
    expect(LONGFORM.publish).toBe(CONFIG.publish.time);
    expect(LONGFORM.teaserLatest).toBe(CONFIG.teaser.latest);
  });
  it("Saturday 10:00 UK, in winter and in summer, in every mode", () => {
    expect(decide("2027-01-02T09:50:00Z").dispatch).toBe(false);
    for (const mode of ["dry-run", "private", "live"]) expect(decide("2027-01-02T10:00:00Z", { mode }).dispatch).toBe(true);
    expect(decide("2027-07-03T08:50:00Z").dispatch).toBe(false);
    expect(decide("2027-07-03T09:00:00Z").dispatch).toBe(true);
    for (const d of ["2026-12-28", "2026-12-30", "2027-01-01"]) expect(decide(`${d}T12:00:00Z`).dispatch).toBe(false);
  });
  it("retries every two hours until Sunday 14:00, at most 6 runs", () => {
    const rows = [row({ status: "FAILED" })];
    const first = run("2027-01-02T10:00:10Z", { conclusion: "failure" });
    expect(decide("2027-01-02T11:50:00Z", { rows, runs: [first] }).dispatch).toBe(false);
    expect(decide("2027-01-02T12:10:00Z", { rows, runs: [first] })).toMatchObject({ dispatch: true, reason: expect.stringContaining("retry") });
    expect(decide("2027-01-03T13:50:00Z", { rows }).dispatch).toBe(true);
    expect(decide("2027-01-03T14:00:00Z", { rows }).dispatch).toBe(false);
    expect(decide("2027-01-03T09:00:00Z", { rows, runs: Array.from({ length: 6 }, (_, i) => run(`2027-01-02T1${i}:00:10Z`)) }).dispatch).toBe(false);
  });
  it("not while a run is active, and not again once the week's video is there", () => {
    expect(decide("2027-01-02T14:00:00Z", { runs: [run("2027-01-02T10:00:10Z", { status: "in_progress", conclusion: null })] }).dispatch).toBe(false);
    for (const status of ["UPLOADED", "IN_FLIGHT", "CHECK", "RENDERED"]) expect(decide("2027-01-02T14:00:00Z", { rows: [row({ status })] }).dispatch).toBe(false);
    // Another mode's row doesn't count.
    expect(decide("2027-01-02T14:00:00Z", { rows: [row({ mode: "dry-run", status: "RENDERED" })] }).dispatch).toBe(true);
  });
  it("live on Sunday: one check at noon, then every tick from 17:00 until public and the teasers are sent", () => {
    const rows = [row()];
    expect(decide("2027-01-03T12:00:00Z", { rows }).dispatch).toBe(true);
    expect(decide("2027-01-03T12:20:00Z", { rows, runs: [run("2027-01-03T12:00:05Z")] }).dispatch).toBe(false);
    expect(decide("2027-01-03T16:50:00Z", { rows }).dispatch).toBe(false);
    expect(decide("2027-01-03T17:00:00Z", { rows }).dispatch).toBe(true);
    expect(decide("2027-01-03T17:10:00Z", { rows, runs: [run("2027-01-03T17:00:05Z")] }).dispatch).toBe(true);
    const pub = [row({ status: "PUBLIC" })];
    expect(decide("2027-01-03T17:20:00Z", { rows: pub, teasers: [teaser({ status: "READY" })] }).dispatch).toBe(true);
    expect(decide("2027-01-03T17:20:00Z", { rows: pub, teasers: [teaser()] }).dispatch).toBe(false);
    expect(decide("2027-01-03T18:00:00Z", { rows: pub, teasers: [teaser()] }).dispatch).toBe(true);
    expect(decide("2027-01-03T18:10:00Z", { rows: pub, teasers: [teaser()], runs: [run("2027-01-03T18:00:05Z")] }).dispatch).toBe(false);
    expect(decide("2027-01-03T18:10:00Z", { rows: pub, teasers: [teaser({ status: "PUBLISHED" })] }).dispatch).toBe(false);
  });
  it("private tests and dry runs have nothing to follow", () => {
    for (const mode of ["private", "dry-run"]) expect(decide("2027-01-03T17:00:00Z", { mode, rows: [row({ mode })] }).dispatch).toBe(false);
  });
});

describe("alerts", () => {
  const alerts = (iso: string, rows: LongformRow[], o: { mode?: string; teasers?: LongformTeaserRow[]; started?: boolean } = {}) => longformAlerts(new Date(iso), o.mode ?? "live", rows, o.teasers ?? [], o.started ?? true).map((a) => a.message);
  it("quiet when all is well, and for dry runs", () => {
    expect(alerts("2027-01-03T18:45:00Z", [row({ status: "PUBLIC" })], { teasers: [teaser({ status: "PUBLISHED" })] })).toEqual([]);
    expect(alerts("2027-01-03T15:00:00Z", [row({ mode: "dry-run", status: "FAILED" })], { mode: "dry-run" })).toEqual([]);
  });
  it("no video by Sunday 14:00, but not before it was ever started", () => {
    expect(alerts("2027-01-03T13:50:00Z", [row({ status: "FAILED", note: "no voice" })])).toEqual([]);
    expect(alerts("2027-01-03T14:00:00Z", [row({ status: "FAILED", note: "no voice" })])[0]).toContain("not rendered in time (no voice)");
    expect(alerts("2027-01-03T14:00:00Z", [])).toHaveLength(1);
    expect(alerts("2027-01-03T14:00:00Z", [], { started: false })).toEqual([]);
  });
  it("unclear upload, forced private, not confirmed public, thumbnail, teasers", () => {
    expect(alerts("2027-01-02T12:00:00Z", [row({ status: "CHECK", note: "no answer" })])[0]).toContain("unclear if the upload arrived");
    expect(alerts("2027-01-02T12:00:00Z", [row({ problem: "YouTube forced the video to private" })])[0]).toContain("forced");
    expect(alerts("2027-01-03T17:30:00Z", [row()])[0]).toContain("not confirmed public");
    expect(alerts("2027-01-02T12:00:00Z", [row({ thumbnail: "failed", note: "thumbnail: refused" })])[0]).toContain("thumbnail");
    const pub = [row({ status: "PUBLIC" })];
    expect(alerts("2027-01-03T19:30:00Z", pub, { teasers: [teaser({ status: "READY" })] })[0]).toContain("not sent");
    expect(alerts("2027-01-03T19:30:00Z", pub, { teasers: [teaser({ status: "SKIPPED", note: "Buffer's queue is full", updated_at: "2027-01-03T19:05:00.000Z" })] })[0]).toContain("queue is full");
  });
  it("a problem seen on every look is logged once", () => {
    let logged = 0;
    for (let m = 0; m < 120; m += 10) {
      const now = new Date(Date.parse("2027-01-03T17:10:00Z") + m * 60_000);
      logged += newAlerts(now, longformAlerts(now, "live", [row({ problem: "still private", updated_at: new Date(now.getTime() - 60_000).toISOString() })], [], true)).length;
    }
    expect(logged).toBe(1);
  });
});

it("/health never shows the title or id of a video that isn't public", () => {
  const h = JSON.stringify(longformHealth("private", [row({ mode: "private", title: "Secret title" })], []));
  expect(h).not.toMatch(/abcdefghijk|Secret title/);
  expect(JSON.stringify(longformHealth("live", [row({ status: "PUBLIC" })], [teaser()]))).toContain("https://www.youtube.com/watch?v=abcdefghijk");
});

describe("the Worker on the real schema", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  function setup(now: Date) {
    const db = sqliteDb();
    applyMigrations(db);
    const prepare = (sql: string) => {
      let args: never[] = [];
      const s = { bind: (...a: never[]) => ((args = a), s), all: async () => ({ results: await db.all(sql, args) }), first: async () => db.first(sql, args), run: async () => db.run(sql, args) };
      return s;
    };
    const dispatched: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const m = /workflows\/([\w-]+\.yml)\/dispatches/.exec(url);
      if (m) {
        // The mode always comes from the config: the Worker sends no inputs.
        expect(JSON.parse(String(init!.body))).toEqual({ ref: "main" });
        return (dispatched.push(m[1]), new Response(null, { status: 204 }));
      }
      if (url.includes("status.json")) return new Response(JSON.stringify({ rankedAt: now.toISOString() }));
      if (init?.method === "POST") return new Response("no", { status: 503 });
      return new Response(JSON.stringify({ workflow_runs: [], workflows: [] }));
    });
    return { db, dispatched, env: { DB: { prepare }, GITHUB_DISPATCH_TOKEN: "t", REPO: "o/r", REF: "main", SITE_URL: "https://site" } as unknown as Env };
  }
  it("starts the render on Saturday next to the other workflows, and shows it on /health", async () => {
    const now = new Date("2027-01-02T10:00:00Z");
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const t = setup(now);
    await tick(t.env, now);
    expect(t.dispatched.filter((w) => w === "longform.yml")).toHaveLength(1);
    expect(t.dispatched).toContain("extras.yml");
    const key = { id: "longform-2027-01-03", mode: "private" as const, week: "2027-01-03", publishAt: new Date("2027-01-03T17:00:00Z") };
    await claimVideo(t.db, key, now);
    await updateVideo(t.db, key, { status: "RENDERED" }, now);
    const h = (await (await worker.fetch!(new Request("https://w/health") as never, t.env)).json()) as { workflows: string[]; longform: { mode: string; videos: { status: string }[] } };
    expect(h.workflows).toContain("longform.yml");
    expect(h.longform).toMatchObject({ mode: "private", videos: [{ status: "RENDERED" }] });
  });
  it("a missing table never stops the other workflows", async () => {
    const now = new Date("2027-01-02T10:00:00Z");
    const t = setup(now);
    const broken = { ...t.env, DB: { prepare: (sql: string) => (/longform_/.test(sql) ? (() => { throw new Error("no such table"); })() : (t.env.DB as unknown as { prepare: (s: string) => unknown }).prepare(sql)) } } as unknown as Env;
    await tick(broken, now);
    expect(t.dispatched).toContain("extras.yml");
    expect(t.dispatched).not.toContain("longform.yml");
  });
});
