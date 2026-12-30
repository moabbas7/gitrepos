/** The Worker's /health and reels dispatch with TikTok and YouTube live, on the real schema (its SQL included). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { claimExtra, updateExtra } from "@/lib/extras/store";
import { insertRow } from "@/lib/reels/journal";

vi.mock("../config/channels.json", () => ({
  default: { tiktok: { mode: "live", handle: "gitrepos.si", id: null, maxImages: 35 }, youtube: { mode: "live", handle: "gitrepos_si", id: null, categoryId: "28", maxPerUkDay: 3 } },
}));
vi.mock("../config/learning.json", () => ({ default: { learning: "on" } }));
// Fixed modes, never the real files' (only Mir changes those).
vi.mock("../config/reels.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "live" } }));
vi.mock("../config/launches.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "dry-run" } }));
vi.mock("../config/story.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "dry-run" } }));
vi.mock("../config/longform.json", async (original) => ({ default: { ...(await original<{ default: object }>()).default, mode: "dry-run" } }));
vi.mock("../config/competitors.json", () => ({ default: { competitors: "on", accounts: ["a.demo", "b.demo"], posts: 12, site: "https://demo.test/" } }));
import worker, { tick, type Env } from "../cron/src/index";

const IG = "6b1ebae4ce80d47a499e1423";

function env() {
  const db = sqliteDb();
  applyMigrations(db);
  const prepare = (sql: string) => {
    let args: never[] = [];
    const s = {
      bind: (...a: never[]) => ((args = a), s),
      all: async () => ({ results: await db.all(sql, args) }),
      first: async () => db.first(sql, args),
      run: async () => db.run(sql, args),
    };
    return s;
  };
  return { db, env: { DB: { prepare }, GITHUB_DISPATCH_TOKEN: "t", REPO: "o/r", REF: "main", SITE_URL: "https://site" } as unknown as Env };
}

/** GitHub, the site and Buffer's schema; records dispatched workflows. */
function network(now: Date) {
  const dispatched: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const m = /workflows\/([\w-]+\.yml)\/dispatches/.exec(url);
    if (m) return (dispatched.push(m[1]), new Response(null, { status: 204 }));
    if (url.includes("status.json")) return new Response(JSON.stringify({ rankedAt: now.toISOString() }));
    if (url.includes("buffer.com") || init?.method === "POST") return new Response("no", { status: 503 });
    return new Response(JSON.stringify({ workflow_runs: [], workflows: [] }));
  });
  return dispatched;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function reel(db: ReturnType<typeof sqliteDb>, day: string, sha: string | null = "x") {
  await insertRow(db, { folder: sha ? "gitrepos_insta_012" : `none:${day}:evening`, channelId: IG, mode: "live", dateUk: day, slot: "evening", status: sha ? "SCHEDULED" : "SKIPPED", slotAt: sha ? `${day}T20:42:00.000Z` : null, captionSha256: sha }, new Date(`${day}T19:40:00Z`));
}
async function sent(db: ReturnType<typeof sqliteDb>, channel: string, status: "SCHEDULED" | "PUBLISHED" | "NEEDS_REVIEW", now: Date, note: string | null = null) {
  const key = { id: `gitrepos_insta_012:${channel}`, mode: "live" as const };
  await claimExtra(db, "channel_posts", { ...key, post_id: "gitrepos_insta_012", channel, kind: "reel", date_uk: "2026-12-22", slot_at: "2026-12-22T20:42:00.000Z" }, now);
  await updateExtra(db, "channel_posts", key, { status, note, link: status === "PUBLISHED" ? "https://t/1" : null }, now);
}

describe("reels.yml dispatch", () => {
  it("goes on until every live channel has the reel, and never when none was accepted", async () => {
    const now = new Date("2026-12-22T19:50:00Z");
    const { db, env: e } = env();
    await reel(db, "2026-12-22");
    let d = network(now);
    await tick(e, now);
    expect(d).toContain("reels.yml");
    await sent(db, "tiktok", "SCHEDULED", now);
    await sent(db, "youtube", "SCHEDULED", now);
    d = network(now);
    await tick(e, now);
    expect(d).not.toContain("reels.yml");

    const none = env();
    await reel(none.db, "2026-12-22", null);
    d = network(now);
    await tick(none.env, now);
    expect(d).not.toContain("reels.yml");
  });

  it("is as before for Instagram when channel_posts can't be read", async () => {
    const now = new Date("2026-12-22T19:50:00Z");
    const { db, env: e } = env();
    await db.run("DROP TABLE channel_posts");
    await reel(db, "2026-12-22");
    const d = network(now);
    await tick(e, now);
    expect(d).not.toContain("reels.yml");
  });
});

describe("/health", () => {
  it("shows each channel's posts and alerts on the flagged one", async () => {
    const now = new Date("2026-12-22T21:30:00Z");
    vi.useFakeTimers({ now, toFake: ["Date"] });
    network(now);
    const { db, env: e } = env();
    await reel(db, "2026-12-22");
    await sent(db, "tiktok", "PUBLISHED", now);
    await sent(db, "youtube", "NEEDS_REVIEW", now, "only a reminder");
    const res = await worker.fetch(new Request("https://w/health"), e);
    const h = (await res.json()) as { alerts: string[]; channels: Record<string, unknown> };
    expect(h.channels).toEqual({
      tiktok: { mode: "live", handle: "@gitrepos.si", via: "Buffer", posts: [{ post: "gitrepos_insta_012", kind: "reel", at: "2026-12-22T20:42:00.000Z", status: "PUBLISHED", note: null, link: "https://t/1" }] },
      youtube: { mode: "live", handle: "@gitrepos_si", via: "YouTube Data API", posts: [{ post: "gitrepos_insta_012", kind: "reel", at: "2026-12-22T20:42:00.000Z", status: "NEEDS_REVIEW", note: "only a reminder", link: null }] },
    });
    expect(h.alerts).toContain("youtube gitrepos_insta_012: NEEDS_REVIEW: only a reminder");
    expect(h.alerts.join()).not.toMatch(/unreadable|tiktok/);
  });

  it("shows a Short uploaded with the YouTube API with its video id, and a refusal once", async () => {
    const now = new Date("2026-12-22T21:30:00Z");
    vi.useFakeTimers({ now, toFake: ["Date"] });
    network(now);
    const { db, env: e } = env();
    await reel(db, "2026-12-22");
    const key = { id: "gitrepos_insta_012:youtube", mode: "live" as const };
    await claimExtra(db, "channel_posts", { ...key, post_id: "gitrepos_insta_012", channel: "youtube", kind: "reel", date_uk: "2026-12-22", slot_at: "2026-12-22T20:42:00.000Z", via: "youtube" }, now);
    await updateExtra(db, "channel_posts", key, { status: "PUBLISHED", youtube_id: "vid00000001", link: "https://www.youtube.com/shorts/vid00000001", note: null }, now);
    const h = (await (await worker.fetch(new Request("https://w/health"), e)).json()) as { alerts: string[]; channels: { youtube: { posts: unknown[] } }; reels: { today: Record<string, unknown> } };
    expect(h.channels.youtube.posts[0]).toMatchObject({ status: "PUBLISHED", via: "youtube api", youtubeId: "vid00000001", link: "https://www.youtube.com/shorts/vid00000001" });
    expect(h.reels.today.evening).toMatchObject({ youtube: { status: "PUBLISHED", youtubeId: "vid00000001" } });
    expect(h.alerts.join()).not.toMatch(/youtube/);

    await updateExtra(db, "channel_posts", key, { status: "ERROR", youtube_id: null, link: null, note: "refused, not retried: YouTube answered HTTP 400" }, now);
    const r = (await (await worker.fetch(new Request("https://w/health"), e)).json()) as { alerts: string[] };
    expect(r.alerts).toContain("youtube gitrepos_insta_012: ERROR: refused, not retried: YouTube answered HTTP 400");
  });
});

describe("/health: morning and evening reels side by side", () => {
  it("shows each slot's Instagram, TikTok and YouTube status, and a skipped Short with its reason", async () => {
    const now = new Date("2026-12-22T08:00:00Z"); // Tuesday
    vi.useFakeTimers({ now, toFake: ["Date"] });
    network(now);
    const { db, env: e } = env();
    await insertRow(db, { folder: "gitrepos_insta_011", channelId: IG, mode: "live", dateUk: "2026-12-22", slot: "morning", status: "PUBLISHED", slotAt: "2026-12-22T06:21:00.000Z", captionSha256: "x" }, now);
    for (const [channel, status, note] of [["tiktok", "PUBLISHED", null], ["youtube", "SKIPPED", "2 Shorts already within 24 h of this one (limit 2 per 24 h): x0 at 2026-12-21T20:42Z, x1 at 2026-12-22T00:10Z"]] as const) {
      const key = { id: `gitrepos_insta_011:${channel}`, mode: "live" as const };
      await claimExtra(db, "channel_posts", { ...key, post_id: "gitrepos_insta_011", channel, kind: "reel", date_uk: "2026-12-22", slot_at: "2026-12-22T06:21:00.000Z" }, now);
      await updateExtra(db, "channel_posts", key, { status, note }, now);
    }
    const h = (await (await worker.fetch(new Request("https://w/health"), e)).json()) as { alerts: string[]; reels: { line: string; today: Record<string, unknown> } };
    expect(h.reels.line).toBe("mode live · 2026-12-22 morning: PUBLISHED (gitrepos_insta_011) · evening: no entry yet");
    expect(h.reels.today.morning).toMatchObject({ publish: "06:21 UK", readyBy: "04:00 UK", folder: "gitrepos_insta_011", instagram: { status: "PUBLISHED" }, tiktok: { status: "PUBLISHED" }, youtube: { status: "SKIPPED", note: expect.stringMatching(/2 Shorts already/) } });
    expect(h.reels.today.evening).toMatchObject({ publish: "20:42 UK", readyBy: "20:25 UK", instagram: "no entry yet", youtube: "no post yet" });
    expect(h.alerts.join("\n")).toMatch(/youtube gitrepos_insta_011: not posted: 2 Shorts already within 24 h/);

    vi.useFakeTimers({ now: new Date("2026-12-23T08:00:00Z"), toFake: ["Date"] }); // Wednesday
    const w = (await (await worker.fetch(new Request("https://w/health"), e)).json()) as { reels: { today: Record<string, unknown> } };
    expect(w.reels.today.morning).toBe("no morning reel today");
  });

  it("dispatches reels.yml in the morning window on Tuesday, not on Wednesday", async () => {
    const { env: e } = env();
    let d = network(new Date("2026-12-22T04:20:00Z"));
    await tick(e, new Date("2026-12-22T04:20:00Z"));
    expect(d).toContain("reels.yml");
    d = network(new Date("2026-12-23T04:20:00Z"));
    await tick(e, new Date("2026-12-23T04:20:00Z"));
    expect(d).not.toContain("reels.yml");
  });
});

describe("learning", () => {
  it("is dispatched at 02:00 UK next to the data workflows, and shown on /health", async () => {
    const now = new Date("2026-12-26T02:00:00Z");
    const { db, env: e } = env();
    let d = network(now);
    await tick(e, now);
    expect(d).toContain("learn.yml");
    expect(d.length).toBeGreaterThan(1); // a data workflow was due too and still went out
    await db.run("INSERT INTO learn_reports VALUES ('2026-12-26', 'partial', ?, '{\"brief\":\"PRIVATE\"}', '2026-12-26T02:04:00.000Z')", [JSON.stringify({ steering: false, briefSheet: "written (1 rows)", problems: ["tiktok metrics missing"] })]);
    d = network(now);
    await tick(e, new Date("2026-12-26T02:10:00Z"));
    expect(d).not.toContain("learn.yml");
    vi.useFakeTimers({ now: new Date("2026-12-26T09:00:00Z"), toFake: ["Date"] });
    const text = await (await worker.fetch(new Request("https://w/health"), e)).text();
    const h = JSON.parse(text) as { alerts: string[]; learning: Record<string, unknown> };
    expect(h.learning).toMatchObject({ switch: "on", day: "2026-12-26", status: "partial", briefSheet: "written (1 rows)" });
    expect(h.alerts).toContain("learning 2026-12-26: tiktok metrics missing");
    expect(text).not.toContain("PRIVATE");
  });
});

describe("competitors", () => {
  const health = async (e: Env, at: string) => {
    vi.useFakeTimers({ now: new Date(at), toFake: ["Date"] });
    network(new Date(at));
    const text = await (await worker.fetch(new Request("https://w/health"), e)).text();
    return { text, h: JSON.parse(text) as { alerts: string[]; competitors: Record<string, unknown> } };
  };
  const mine = (alerts: string[]) => alerts.filter((a) => a.startsWith("competitors"));

  it("shows last read, method, posts and blocked per source, and alerts when a day was skipped", async () => {
    const { db, env: e } = env();
    let r = await health(e, "2026-12-26T09:00:00Z");
    expect(r.h.competitors).toEqual({ switch: "on", "instagram:a.demo": { lastRead: "not read yet" }, "instagram:b.demo": { lastRead: "not read yet" }, "site:demo.test": { lastRead: "not read yet" } });
    expect(mine(r.h.alerts)).toEqual([]);

    const read = (day: string, source: string, status: string, method: string | null, posts: number, reason: string | null) => db.run("INSERT INTO competitor_reads VALUES (?, ?, ?, ?, ?, 777123, ?, ?)", [day, source, status, method, posts, reason, `${day}T02:06:00.000Z`]);
    await read("2026-12-25", "instagram:b.demo", "ok", "instaloader", 12, null);
    await read("2026-12-26", "instagram:a.demo", "ok", "instaloader", 12, null);
    await read("2026-12-26", "instagram:b.demo", "failed", "camoufox", 0, "login_wall");
    await read("2026-12-26", "site:demo.test", "started", null, 0, null);
    await db.run("INSERT INTO competitor_analysis VALUES ('2026-12-26', 'PRIVATE', 'PRIVATE', '')");
    r = await health(e, "2026-12-26T09:00:00Z");
    expect(r.h.competitors).toMatchObject({
      "instagram:a.demo": { lastRead: "2026-12-26T02:06:00.000Z", method: "instaloader", posts: 12, blocked: false },
      "instagram:b.demo": { lastRead: "2026-12-25T02:06:00.000Z", status: "failed", method: "camoufox", blocked: true, reason: "login_wall" },
    });
    expect(mine(r.h.alerts)).toEqual(["competitors 2026-12-26: instagram:b.demo not read, blocked (login_wall)", "competitors 2026-12-26: site:demo.test not read (the step stopped)"]);
    expect(r.text).not.toMatch(/PRIVATE|777123/);

    expect(mine((await health(e, "2026-12-27T04:00:00Z")).h.alerts)).toHaveLength(2); // the night isn't over
    expect(mine((await health(e, "2026-12-27T05:10:00Z")).h.alerts)[0]).toBe("competitors 2026-12-27: instagram:a.demo was not tried (did learn.yml run?)");
  });
});
