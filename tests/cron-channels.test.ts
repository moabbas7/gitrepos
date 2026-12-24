/** The Worker's /health and reels dispatch with TikTok and YouTube live, on the real schema (its SQL included). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { claimExtra, updateExtra } from "@/lib/extras/store";
import { insertRow } from "@/lib/reels/journal";

vi.mock("../config/channels.json", () => ({
  default: { tiktok: { mode: "live", handle: "gitrepos.si", id: null, maxImages: 35 }, youtube: { mode: "live", handle: "gitrepos_si", id: null, categoryId: "28", maxPer24h: 2 } },
}));
vi.mock("../config/learning.json", () => ({ default: { learning: "on" } }));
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
      tiktok: { mode: "live", handle: "@gitrepos.si", posts: [{ post: "gitrepos_insta_012", kind: "reel", at: "2026-12-22T20:42:00.000Z", status: "PUBLISHED", note: null, link: "https://t/1" }] },
      youtube: { mode: "live", handle: "@gitrepos_si", posts: [{ post: "gitrepos_insta_012", kind: "reel", at: "2026-12-22T20:42:00.000Z", status: "NEEDS_REVIEW", note: "only a reminder", link: null }] },
    });
    expect(h.alerts).toContain("youtube gitrepos_insta_012: NEEDS_REVIEW: only a reminder");
    expect(h.alerts.join()).not.toMatch(/unreadable|tiktok/);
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
