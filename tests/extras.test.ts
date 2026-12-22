/** jobs/extras.ts end to end against a fake Buffer: Story and launch posts, dry-run, duplicates, read-back. */
import { describe, expect, it, vi } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { claimExtra, getExtra, liveLaunchesBetween, updateExtra, type ExtrasMode } from "@/lib/extras/store";
import { extrasMode } from "@/lib/extras/mode";
import { LAUNCHES } from "@/lib/launches/config";
import { formatPrice, PRICES, priceLabel } from "@/lib/promote/currency";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { BUFFER_URL, UPLOAD_URL } from "@/lib/social/buffer";
import { parseStoryConfig } from "@/lib/story/config";
import type { SocialRepo } from "@/lib/social/types";
import { renderStory, STORY_VARIANTS, storyText, storyVariant } from "@/lib/story/slides";
import { runLaunches, runStory, settleTable, type LaunchDeps } from "../jobs/extras";

type Post = { id: string; text?: string; status: string; schedulingType: string; dueAt: string; assets: { id: string }[]; type: string; externalLink?: string; error?: { message: string } };
const f = (n: string) => ({ name: n.replace("!", ""), type: { kind: n.endsWith("!") ? "NON_NULL" : "SCALAR" } });
const SCHEMA = {
  CreatePostInput: { inputFields: ["text", "channelId!", "mode!", "dueAt", "assets!", "schedulingType!", "metadata", "needsApproval!", "saveToDraft"].map(f) },
  ImageAssetInput: { inputFields: ["id", "metadata"].map(f) },
  InstagramPostMetadataInput: { inputFields: ["type!", "shouldShareToFeed!"].map(f) },
  TikTokPostMetadataInput: { inputFields: ["title"].map(f) },
};

function fakeBuffer(o: { create?: "ok" | "timeout" | "timeout-created" | "reject"; stored?: Partial<Post>; uploadFails?: number; deleteFails?: boolean } = {}) {
  const inputs: Record<string, never>[] = [];
  const deleted: string[] = [];
  const posts = new Map<string, Post>();
  let uploads = 0;
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
    if (url === UPLOAD_URL) return ++uploads <= (o.uploadFails ?? 0) ? new Response("busy", { status: 500 }) : new Response(JSON.stringify({ id: `a${uploads}`, status: "ready" }), { status: 201 });
    expect(url).toBe(BUFFER_URL);
    const { query, variables } = JSON.parse(String(init!.body));
    if (query.includes("__type(")) return ok(SCHEMA);
    if (query.includes("organizations")) return ok({ account: { organizations: [{ id: "org" }] } });
    if (query.includes("channels(")) return ok({ channels: [{ id: "ig", name: "g", service: "instagram", type: "business", isDisconnected: false, isQueuePaused: false }] });
    if (query.includes("createPost")) {
      const i = variables.input;
      inputs.push(i);
      if (o.create === "timeout") throw new Error("timed out");
      if (o.create === "reject") return ok({ createPost: { __typename: "InvalidInputError", message: "no" } });
      const id = `p${inputs.length}`;
      posts.set(id, { id, text: i.text, status: "scheduled", schedulingType: i.schedulingType, dueAt: i.dueAt, type: i.metadata.instagram.type, assets: i.assets.map((x: { image: { id: string } }) => ({ id: x.image.id })), ...o.stored });
      if (o.create === "timeout-created") throw new Error("timed out");
      return ok({ createPost: { __typename: "PostActionSuccess", post: { id } } });
    }
    if (query.includes("deletePost")) {
      if (o.deleteFails) return ok({ deletePost: { __typename: "UnexpectedError", message: "try later" } });
      deleted.push(variables.input.id);
      return ok({ deletePost: { __typename: "DeletePostSuccess", id: variables.input.id } });
    }
    if (query.includes("posts(")) return ok({ posts: { edges: [...posts.values()].map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } } });
    const p = posts.get(variables.input.id);
    return ok({ post: p ? { ...p, metadata: { type: p.type } } : null });
  });
  return { buffer: new ReelBuffer({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }), inputs, deleted, posts, fetchImpl };
}

function setup(iso: string, buffer: ReelBuffer | null) {
  const db = sqliteDb();
  applyMigrations(db);
  const clock = { now: new Date(iso) };
  const lines: string[] = [];
  return { db, clock, lines, d: { db, now: () => clock.now, buffer, channelId: "ig", publish: (id: string, p: Buffer[]) => p.map((_, i) => `https://img/${id}/${i + 1}.png`), report: (l: string) => void lines.push(l) } };
}
const STORY = { mode: "live" as const, time: "12:00" };
const row = (db: ReturnType<typeof sqliteDb>, mode: ExtrasMode = "live", day = "2026-12-22") => getExtra(db, "promo_stories", `story-${day}`, mode);

describe("modes", () => {
  it("only live sends, and a forced dry run never does", () => {
    for (const mode of ["dry-run", "live"] as const) expect(parseStoryConfig({ mode, time: "12:00" })).toEqual({ mode, time: "12:00" });
    expect(extrasMode("dry-run", false)).toEqual({ mode: "dry-run", sends: false });
    expect(extrasMode("live", true)).toEqual({ mode: "dry-run", sends: false });
    expect(extrasMode("live", false)).toEqual({ mode: "live", sends: true });
    expect(() => parseStoryConfig({ mode: "yes", time: "12:00" })).toThrow(/mode/);
  });
});

describe("Story image", () => {
  it("says exactly the three lines, with the price from config/prices.json", () => {
    expect(storyText(priceLabel("story", "USD"), "gitrepos.si")).toEqual({ title: "Promote your GitHub repo or product", price: `Stories from ${formatPrice(PRICES.story.USD.price, "USD")}`, dm: "DM @gitrepos.si" });
  });

  it("rotates 4 designs, one per day, all 1080×1920", async () => {
    const days = ["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"].map(storyVariant);
    expect(new Set(days.slice(0, 4)).size).toBe(STORY_VARIANTS);
    expect(days[4]).toBe(days[0]);
    const pngs = await Promise.all([0, 1, 2, 3].map((v) => renderStory(storyText("$2.99", "gitrepos.si"), v)));
    for (const p of pngs) expect([p.readUInt32BE(16), p.readUInt32BE(20)]).toEqual([1080, 1920]);
    expect(new Set(pngs.map((p) => p.length)).size).toBe(4);
  });
});

describe("Story in Buffer", () => {
  it("is one automatic Story at 12:00 UK: image only, no text, and never made twice", async () => {
    const b = fakeBuffer();
    const { db, d } = setup("2026-12-22T08:00:00Z", b.buffer);
    expect(await runStory(d, STORY, "live")).toEqual({ status: "SCHEDULED", ok: true });
    expect(b.inputs).toHaveLength(1);
    expect(b.inputs[0]).toEqual({ channelId: "ig", mode: "customScheduled", dueAt: "2026-12-22T12:00:00.000Z", schedulingType: "automatic", needsApproval: false, assets: [{ image: { id: "a1" } }], metadata: { instagram: { type: "story", shouldShareToFeed: false } } });
    expect(await row(db)).toMatchObject({ status: "SCHEDULED", buffer_post_id: "p1" });
    for (let i = 0; i < 3; i++) await runStory(d, STORY, "live");
    expect(b.inputs).toHaveLength(1);
  });

  it("is at 12:00 UK in summer too", async () => {
    const b = fakeBuffer();
    const { d } = setup("2026-07-14T07:00:00Z", b.buffer);
    await runStory(d, STORY, "live");
    expect(b.inputs[0].dueAt).toBe("2026-07-14T11:00:00.000Z");
  });

  it("deletes it and flags it when Buffer won't publish it automatically, or not as a Story", async () => {
    for (const [stored, why] of [[{ schedulingType: "notification" }, /not automatic publishing.*Deleted/], [{ type: "post" }, /is a post, not a story/], [{ text: "hello" }, /has text/]] as [Partial<Post>, RegExp][]) {
      const b = fakeBuffer({ stored });
      const { db, d } = setup("2026-12-22T08:00:00Z", b.buffer);
      expect((await runStory(d, STORY, "live")).ok).toBe(false);
      expect(b.deleted).toEqual(["p1"]);
      expect(await row(db)).toMatchObject({ status: "NEEDS_REVIEW", note: expect.stringMatching(why) });
      await runStory(d, STORY, "live");
      expect(b.inputs).toHaveLength(1);
    }
  });

  it("says so when the unwanted post can't be deleted", async () => {
    const b = fakeBuffer({ stored: { schedulingType: "notification" }, deleteFails: true });
    const { db, d } = setup("2026-12-22T08:00:00Z", b.buffer);
    await runStory(d, STORY, "live");
    expect(await row(db)).toMatchObject({ status: "CHECK", note: expect.stringMatching(/delete it in Buffer by hand/) });
  });

  it("retries a failure from before the create call, until it is too late", async () => {
    const b = fakeBuffer({ uploadFails: 1 });
    const { db, d, clock } = setup("2026-12-22T08:00:00Z", b.buffer);
    expect((await runStory(d, STORY, "live")).status).toBe("FAILED");
    expect(b.inputs).toHaveLength(0);
    clock.now = new Date("2026-12-22T09:00:00Z");
    expect((await runStory(d, STORY, "live")).status).toBe("SCHEDULED");
    expect(await row(db)).toMatchObject({ attempts: 2, note: null });

    const late = setup("2026-12-22T11:55:00Z", fakeBuffer().buffer);
    expect(await runStory(late.d, STORY, "live")).toEqual({ status: "too late", ok: true });
    expect(await row(late.db)).toBeNull();
  });

  it("never repeats a create call whose result is unclear; it finds the post in Buffer instead", async () => {
    const b = fakeBuffer({ create: "timeout-created" });
    const { db, d, clock } = setup("2026-12-22T08:00:00Z", b.buffer);
    expect((await runStory(d, STORY, "live")).status).toBe("CHECK");
    clock.now = new Date("2026-12-22T09:00:00Z");
    expect(await settleTable(d, "promo_stories")).toBe(0);
    expect(await row(db)).toMatchObject({ status: "SCHEDULED", buffer_post_id: "p1" });
    await runStory(d, STORY, "live");
    expect(b.inputs).toHaveLength(1);

    const none = fakeBuffer({ create: "timeout" });
    const s = setup("2026-12-22T08:00:00Z", none.buffer);
    await runStory(s.d, STORY, "live");
    expect(await settleTable(s.d, "promo_stories")).toBe(1);
    await runStory(s.d, STORY, "live");
    expect(none.inputs).toHaveLength(1);
    expect(await row(s.db)).toMatchObject({ status: "CHECK" });
  });

  it("records how it ended: sent, error, or still not sent", async () => {
    for (const [after, want] of [[{ status: "sent", externalLink: "https://instagram.com/s/1" }, { status: "PUBLISHED", link: "https://instagram.com/s/1" }], [{ status: "error", error: { message: "token expired" } }, { status: "ERROR", note: "Buffer: token expired" }], [{}, { status: "ERROR", note: expect.stringMatching(/not sent 40 min/) }]] as const) {
      const b = fakeBuffer();
      const { db, d, clock } = setup("2026-12-22T08:00:00Z", b.buffer);
      await runStory(d, STORY, "live");
      Object.assign(b.posts.get("p1")!, after);
      clock.now = new Date("2026-12-22T12:40:00Z");
      await settleTable(d, "promo_stories");
      expect(await row(db)).toMatchObject(want);
    }
  });

  it("dry-run makes no Buffer calls and doesn't block going live the same day", async () => {
    const b = fakeBuffer();
    const { db, d } = setup("2026-12-22T08:00:00Z", b.buffer);
    expect(await runStory(d, { ...STORY, mode: "dry-run" }, "dry-run")).toEqual({ status: "DRY_RUN", ok: true });
    expect(b.fetchImpl).not.toHaveBeenCalled();
    expect(await runStory(d, STORY, "live")).toMatchObject({ status: "SCHEDULED" });
    expect((await row(db, "dry-run"))!.status).toBe("DRY_RUN");
  });
});

describe("claims", () => {
  it("a crashed PREPARING row is taken over after 30 min; an IN_FLIGHT one never is", async () => {
    const { db } = setup("2026-12-22T08:00:00Z", null);
    const key = { id: "story-2026-12-22", mode: "live" as const };
    const r = { ...key, date_uk: "2026-12-22", slot_at: "2026-12-22T12:00:00Z", variant: 1 };
    const t = (m: number) => new Date(Date.parse("2026-12-22T08:00:00Z") + m * 60_000);
    expect(await claimExtra(db, "promo_stories", r, t(0))).toBe(true);
    expect(await claimExtra(db, "promo_stories", r, t(10))).toBe(false);
    expect(await claimExtra(db, "promo_stories", r, t(40))).toBe(true);
    await updateExtra(db, "promo_stories", key, { status: "IN_FLIGHT" }, t(41));
    expect(await claimExtra(db, "promo_stories", r, t(600))).toBe(false);
  });
});

// ---------------------------------------------------------------------------

const ARTICLE = `<main><h1>x</h1><p>Voyager 2 is a new assistant that plans whole projects for you and your team.</p><p>It can run for 6 hours without any help from you.</p>
<p>It reads files from your computer and keeps notes as it works.</p><p>Voyager 2 is available today in ChatGPT for all paid plans.</p><p>${"More text about how it was made and tested. ".repeat(6)}</p></main>`;
const rss = (items: [string, string, string][]) => `<rss>${items.map(([t, u, d]) => `<item><title>${t}</title><link>${u}</link><pubDate>${d}</pubDate></item>`).join("")}</rss>`;

function launchSetup(iso: string, buffer: ReelBuffer | null, feeds: Record<string, string>) {
  const s = setup(iso, buffer);
  const web = vi.fn(async (url: string) => {
    const source = LAUNCHES.sources.find((x) => x.url === url);
    if (source) return feeds[source.id] ? new Response(feeds[source.id]) : new Response("", { status: 503 });
    return new Response(ARTICLE);
  });
  const d: LaunchDeps = { ...s.d, fetchImpl: web as unknown as typeof fetch, gemini: { apiKey: "" }, related: async () => [] };
  return { ...s, d, web, feeds };
}
const VOYAGER = "https://openai.com/index/voyager-2";
const official = rss([["Introducing Voyager 2", VOYAGER, "Tue, 22 Dec 2026 12:30:00 GMT"], ["Introducing Atlas Mini", "https://openai.com/index/atlas-mini", "Tue, 22 Dec 2026 12:00:00 GMT"]]);

describe("launch posts", () => {
  it("posts the newest official launch once, with its source link, clear of the other posts", async () => {
    const b = fakeBuffer();
    const { d, db, clock } = launchSetup("2026-12-22T13:00:00Z", b.buffer, { "openai-news": official });
    const r = await runLaunches(d, LAUNCHES, "live");
    expect(r).toMatchObject({ ok: true, posted: true });
    expect(r.sources["openai-news"]).toBe(2);
    expect(r.sources["verge-ai"]).toMatch(/error: HTTP 503/);
    expect(b.inputs[0]).toMatchObject({ dueAt: "2026-12-22T13:30:00.000Z", schedulingType: "automatic", metadata: { instagram: { type: "post", shouldShareToFeed: true } } });
    expect(String(b.inputs[0].text)).toContain(`Source: ${VOYAGER}\n\nComment LINK for every link.\n`);
    // Later checks: today has its post, so Atlas Mini waits and Voyager is never posted again.
    clock.now = new Date("2026-12-22T15:00:00Z");
    expect((await runLaunches(d, LAUNCHES, "live")).result).toMatch(/already has its launch post.*waiting: Atlas Mini/);
    expect(b.inputs).toHaveLength(1);
    // Next morning: the one still under 24 h old goes out at 09:00, and Voyager doesn't come back.
    clock.now = new Date("2026-12-23T08:00:00Z");
    await runLaunches(d, LAUNCHES, "live");
    clock.now = new Date("2026-12-23T10:00:00Z");
    await runLaunches(d, LAUNCHES, "live");
    expect(b.inputs.map((i) => i.dueAt)).toEqual(["2026-12-22T13:30:00.000Z", "2026-12-23T09:00:00.000Z"]);
    const live = await liveLaunchesBetween(db, new Date("2026-12-20"), new Date("2026-12-30"));
    expect(live.map((l) => [l.source_url, l.source_label])).toEqual([[VOYAGER, "openai.com"], ["https://openai.com/index/atlas-mini", "openai.com"]]);
  });

  it("uses the launch hashtags, whatever language the related repos are in", async () => {
    const b = fakeBuffer();
    const { d } = launchSetup("2026-12-22T13:00:00Z", b.buffer, { "openai-news": official });
    const repo = { id: 1, owner: "a", name: "b", description: "A tool", summary: null, topics: [], language: "TypeScript", avatarUrl: null, stars: 10, spark: [] } as unknown as SocialRepo;
    expect(await runLaunches({ ...d, related: async () => [repo] }, LAUNCHES, "live")).toMatchObject({ posted: true });
    expect(String(b.inputs[0].text)).toContain("Related on GitHub: a/b");
    expect(String(b.inputs[0].text).split("\n\n").at(-1)).toBe("#opensource #github #ai #developer #coding");
  });

  it("the same launch from another source is not a second post", async () => {
    const b = fakeBuffer();
    const s = launchSetup("2026-12-22T13:00:00Z", b.buffer, { "openai-news": rss([["Introducing Voyager 2", VOYAGER, "Tue, 22 Dec 2026 12:30:00 GMT"]]) });
    await runLaunches(s.d, LAUNCHES, "live");
    s.clock.now = new Date("2026-12-23T08:00:00Z");
    s.feeds["openai-news"] = rss([["Introducing OpenAI Voyager 2 for teams", "https://openai.com/index/voyager-2-teams", "Tue, 22 Dec 2026 18:00:00 GMT"]]);
    expect((await runLaunches(s.d, LAUNCHES, "live")).result).toBe("no new launch");
    expect(b.inputs).toHaveLength(1);
  });

  it("a launch found too late waits for the morning; an old one is dropped", async () => {
    const b = fakeBuffer();
    const s = launchSetup("2026-12-22T20:00:00Z", b.buffer, { "openai-news": rss([["Introducing Voyager 2", VOYAGER, "Tue, 22 Dec 2026 19:00:00 GMT"]]) });
    expect((await runLaunches(s.d, LAUNCHES, "live")).result).toMatch(/waits for the morning/);
    expect(b.inputs).toHaveLength(0);
    s.clock.now = new Date("2026-12-23T08:00:00Z");
    await runLaunches(s.d, LAUNCHES, "live");
    expect(b.inputs[0].dueAt).toBe("2026-12-23T09:00:00.000Z");

    const old = launchSetup("2026-12-23T20:00:00Z", b.buffer, { "openai-news": rss([["Introducing Voyager 2", VOYAGER, "Tue, 22 Dec 2026 19:00:00 GMT"]]) });
    expect((await runLaunches(old.d, LAUNCHES, "live")).result).toBe("no new launch");
  });

  it("dry-run builds and stores it, with no Buffer calls and nothing for /latest", async () => {
    const b = fakeBuffer();
    const { d, db, lines } = launchSetup("2026-12-22T13:00:00Z", b.buffer, { "openai-news": official });
    expect(await runLaunches(d, LAUNCHES, "dry-run")).toMatchObject({ ok: true, posted: false, result: expect.stringMatching(/DRY_RUN/) });
    expect(b.fetchImpl).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain("OpenAI just launched Voyager 2");
    expect(await liveLaunchesBetween(db, new Date("2026-12-20"), new Date("2026-12-30"))).toEqual([]);
  });

  it("retries under the same id after a failure before the create call, and never after an unclear one", async () => {
    const b = fakeBuffer({ uploadFails: 1 });
    const s = launchSetup("2026-12-22T13:00:00Z", b.buffer, { "openai-news": rss([["Introducing Voyager 2", VOYAGER, "Tue, 22 Dec 2026 12:30:00 GMT"]]) });
    expect(await runLaunches(s.d, LAUNCHES, "live")).toMatchObject({ ok: false });
    s.clock.now = new Date("2026-12-22T14:00:00Z");
    expect(await runLaunches(s.d, LAUNCHES, "live")).toMatchObject({ posted: true });
    expect(await s.db.all("SELECT id, attempts FROM launch_posts")).toMatchObject([{ attempts: 2 }]);

    const c = fakeBuffer({ create: "timeout" });
    const u = launchSetup("2026-12-22T13:00:00Z", c.buffer, { "openai-news": official });
    await runLaunches(u.d, LAUNCHES, "live");
    u.clock.now = new Date("2026-12-22T14:00:00Z");
    await runLaunches(u.d, LAUNCHES, "live");
    expect(c.inputs).toHaveLength(1);
  });

  it("fails the check only when no source can be read", async () => {
    const s = launchSetup("2026-12-22T13:00:00Z", null, {});
    expect(await runLaunches(s.d, LAUNCHES, "live")).toMatchObject({ ok: false, result: "no source could be read" });
  });
});
