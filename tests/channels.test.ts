/** TikTok and YouTube (lib/channels) against a fake Buffer: lookup, copy, limits, sending once, read-back, independence. */
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import channelsJson from "@/config/channels.json";
import { parseChannelsConfig, type ChannelName, type ChannelsConfig } from "@/lib/channels/config";
import { channelText, LINKS_LINE, wholeWords, withLinksLine } from "@/lib/channels/copy";
import { runDraftTest } from "@/lib/channels/draft-test";
import { selectSlides } from "@/lib/channels/media";
import { channelFinder, channelRow, exceedsDailyMax, isLimitRefusal, removeFromChannels, settleChannels, type ChannelDeps } from "@/lib/channels/push";
import { matchesHandle } from "@/lib/channels/resolve";
import { runCarouselChannels, runLaunchChannels, runReelChannels } from "@/lib/channels/run";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { MAX_ATTEMPTS, STALE_MS } from "@/lib/extras/store";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { parseReelsConfig } from "@/lib/reels/config";
import { insertRow } from "@/lib/reels/journal";
import type { LogRow } from "@/lib/reels/rows";
import type { ReelsDeps } from "@/lib/reels/run";
import { BUFFER_URL, BufferClient, UPLOAD_URL } from "@/lib/social/buffer";
import { SOCIAL } from "@/lib/social/config";
import { getPost, insertPost, postsBetween, updatePost } from "@/lib/social/store";
import { bufferSchemaProblems, CHANNEL_MAX_ATTEMPTS, CHANNEL_STALE_MS, channelAlerts, reelChannelsPending, type ChannelPostRow } from "../cron/src/plan";
import { skipPost } from "../jobs/social";

const MIN = 60_000;
const IG = "aaaaaaaaaaaaaaaaaaaaaaaa";
const IDS = { tiktok: "bbbbbbbbbbbbbbbbbbbbbbbb", youtube: "cccccccccccccccccccccccc" } as const;
/** Fixture reels config (never the real file's mode): morning Tue/Thu/Sat/Sun, evening daily. */
const REELS = parseReelsConfig({
  mode: "live",
  channel: { id: IG, service: "instagram" },
  slots: [
    { slot: "morning", days: ["Tue", "Thu", "Sat", "Sun"], time: "06:21", readyBy: "04:00", window: { start: "04:05", cutoff: "06:05" } },
    { slot: "evening", days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], time: "20:42", readyBy: "20:25", window: { start: "19:30", cutoff: "20:25" } },
  ],
  draftFolder: null,
});
const config = (tiktok: "draft" | "live", youtube: "draft" | "live"): ChannelsConfig => ({
  tiktok: { mode: tiktok, handle: "gitrepos.si", id: null, maxImages: 35 },
  youtube: { mode: youtube, handle: "gitrepos_si", id: null, categoryId: "28", maxPer24h: 2 },
});

// ---------------------------------------------------------------------------
// Fake Buffer
// ---------------------------------------------------------------------------

type Post = { id: string; channelId: string; text: string; status: string; schedulingType: string; dueAt: string | null; assets: { id: string }[]; metadata: Record<string, unknown>; externalLink?: string; error?: { message: string } };
type Input = { channelId: string; text: string; dueAt?: string; saveToDraft?: boolean; schedulingType: string; assets: Record<string, { id: string }>[]; metadata?: Record<string, Record<string, unknown>> };
interface Options {
  channels?: Record<string, unknown>[];
  /** Per channel id: what the create call does. */
  create?: Record<string, "reject" | "limit" | "timeout" | "timeout-created">;
  stored?: Partial<Post>;
  uploadFails?: number;
  deleteFails?: boolean;
  atLimit?: string[];
  /** What dailyPostingLimits reports for a channel in atLimit (default: 1 sent + 1 scheduled, limit 2). */
  limitReading?: { limit: number | null; sent: number; scheduled: number };
  limitDown?: boolean;
}

const chan = (id: string, service: string, name: string, over = {}) => ({ id, service, name, displayName: null, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false, ...over });
const CHANS = [chan(IG, "instagram", "gitrepos.si"), chan(IDS.tiktok, "tiktok", "gitrepos.si"), chan(IDS.youtube, "youtube", "GitRepos", { externalLink: "https://www.youtube.com/@gitrepos_si" })];

function fakeBuffer(o: Options = {}) {
  const inputs: Input[] = [];
  const deleted: string[] = [];
  const uploads: { name: string; bytes: Buffer }[] = [];
  const posts = new Map<string, Post>();
  let calls = 0;
  let tries = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls++;
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
    if (url === UPLOAD_URL) {
      if (++tries <= (o.uploadFails ?? 0)) return new Response("busy", { status: 500 });
      const meta = (init!.headers as Record<string, string>)["Upload-Metadata"];
      uploads.push({ name: Buffer.from(/filename (\S+?),/.exec(meta)![1], "base64").toString(), bytes: Buffer.from(init!.body as Uint8Array) });
      return new Response(JSON.stringify({ id: `a${uploads.length}`, status: "processing" }), { status: 201 });
    }
    expect(url).toBe(BUFFER_URL);
    const { query, variables } = JSON.parse(String(init!.body));
    if (query.includes("organizations")) return ok({ account: { organizations: [{ id: "other" }, { id: "org" }] } });
    if (query.includes("channels(")) return ok({ channels: variables.input.organizationId === "org" ? (o.channels ?? CHANS) : [chan("x", "tiktok", "gitrepos.si")] });
    if (query.includes("dailyPostingLimits")) {
      if (o.limitDown) return new Response("down", { status: 503 });
      const id = variables.input.channelIds[0];
      return ok({ dailyPostingLimits: [{ channelId: id, isAtLimit: !!o.atLimit?.includes(id), ...(o.limitReading ?? { limit: 2, scheduled: 1, sent: 1 }) }] });
    }
    if (query.includes("assets(input")) return ok({ assets: { edges: variables.input.ids.map((id: string) => ({ node: { id, status: "ready" } })) } });
    if (query.includes("createPost")) {
      const i = variables.input as Input;
      inputs.push(i);
      const how = o.create?.[i.channelId];
      if (how === "timeout") throw new Error("timed out");
      if (how === "reject") return ok({ createPost: { __typename: "InvalidInputError", message: "no" } });
      if (how === "limit") return ok({ createPost: { __typename: "LimitReachedError", message: "You have reached the daily posting limit for this channel" } });
      const id = `p${inputs.length}`;
      posts.set(id, {
        id,
        channelId: i.channelId,
        text: i.text,
        status: i.saveToDraft ? "draft" : "scheduled",
        schedulingType: i.schedulingType,
        dueAt: i.dueAt ?? null,
        assets: i.assets.map((a) => ({ id: Object.values(a)[0].id })),
        metadata: { ...(i.metadata?.youtube ?? i.metadata?.tiktok ?? {}) },
        ...o.stored,
      });
      if (how === "timeout-created") throw new Error("timed out");
      return ok({ createPost: { __typename: "PostActionSuccess", post: { id } } });
    }
    if (query.includes("deletePost")) {
      if (o.deleteFails) return ok({ deletePost: { __typename: "UnexpectedError", message: "try later" } });
      deleted.push(variables.input.id);
      posts.delete(variables.input.id);
      return ok({ deletePost: { __typename: "DeletePostSuccess", id: variables.input.id } });
    }
    if (query.includes("posts(")) {
      const f = variables.input.filter;
      const hit = [...posts.values()].filter((p) => f.channelIds.includes(p.channelId) && f.status.includes(p.status) && (!f.dueAt || (p.dueAt! >= f.dueAt.start && p.dueAt! <= f.dueAt.end)));
      return ok({ posts: { edges: hit.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } } });
    }
    return ok({ post: posts.get(variables.input.id) ?? null });
  };
  const add = (channelId: string, dueAt: string, status = "sent", over: Partial<Post> = {}) => posts.set(`x${posts.size}`, { id: `x${posts.size}`, channelId, text: "by hand", status, schedulingType: "automatic", dueAt, assets: [], metadata: {}, ...over });
  return { buffer: new ReelBuffer({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }), inputs, deleted, uploads, posts, add, calls: () => calls };
}

function setup(iso: string, b: ReturnType<typeof fakeBuffer>, cfg: ChannelsConfig) {
  const db = sqliteDb();
  applyMigrations(db);
  const clock = { now: new Date(iso) };
  const lines: string[] = [];
  /** A new run: channels are looked up again. */
  const deps = (c = cfg): ChannelDeps => ({ db, now: () => clock.now, sleep: async () => {}, buffer: b.buffer, cfg: c, find: channelFinder(b.buffer, c, IG), report: (l) => void lines.push(l) });
  return { db, clock, lines, deps };
}

let png: Buffer;
beforeAll(async () => {
  png = await sharp({ create: { width: 108, height: 135, channels: 4, background: "#123456" } }).png().toBuffer();
});
const load = async (urls: string[]) => urls.map(() => png);

// ---------------------------------------------------------------------------

describe("config/channels.json", () => {
  it("is valid and names the right accounts", () => {
    const c = parseChannelsConfig(channelsJson);
    expect([c.tiktok.handle, c.youtube.handle]).toEqual(["gitrepos.si", "gitrepos_si"]);
  });

  it("refuses an unknown mode or more Shorts than the free plan allows", () => {
    expect(() => parseChannelsConfig({ ...channelsJson, tiktok: { ...channelsJson.tiktok, mode: "on" } })).toThrow(/tiktok.mode/);
    expect(() => parseChannelsConfig({ ...channelsJson, youtube: { ...channelsJson.youtube, maxPer24h: 3 } })).toThrow(/maxPer24h/);
    expect(() => parseChannelsConfig({ tiktok: channelsJson.tiktok })).toThrow(/youtube is missing/);
  });
});

describe("finding the channel", () => {
  const find = (channels: Record<string, unknown>[], name: ChannelName = "tiktok", cfg = config("live", "live")) => channelFinder(fakeBuffer({ channels }).buffer, cfg, IG)(name);

  it("matches service + exact handle, in Instagram's organisation only", async () => {
    expect(await find(CHANS)).toMatchObject({ id: IDS.tiktok, organizationId: "org" });
    expect(await find(CHANS, "youtube")).toMatchObject({ id: IDS.youtube }); // named by its title; the handle is in its URL
    expect(matchesHandle({ name: "@GitRepos.si", displayName: null, externalLink: null }, "gitrepos.si")).toBe(true);
    expect(matchesHandle({ name: "gitrepos.si.fan", displayName: "Git", externalLink: null }, "gitrepos.si")).toBe(false);
  });

  it("fails on none, several, or a different id than in config", async () => {
    await expect(find([CHANS[0], chan("t", "tiktok", "someone")])).rejects.toThrow(/exactly one tiktok channel @gitrepos.si in Buffer, found 0 \(tiktok channels there: someone\)/);
    await expect(find([...CHANS, chan("t2", "tiktok", "gitrepos.si")])).rejects.toThrow(/found 2/);
    await expect(find(CHANS.slice(1))).rejects.toThrow(/no Buffer organisation/);
    const cfg = config("live", "live");
    cfg.tiktok.id = "dddddddddddddddddddddddd";
    await expect(find(CHANS, "tiktok", cfg)).rejects.toThrow(/config\/channels.json says d/);
  });
});

describe("finding YouTube by name (Buffer shows it without a handle)", () => {
  const yt = (id: string, name: string, over = {}) => chan(id, "youtube", name, over);
  const find = (channels: Record<string, unknown>[], id: string | null = null) => {
    const cfg = config("live", "live");
    Object.assign(cfg.youtube, { name: channelsJson.youtube.name, id });
    return channelFinder(fakeBuffer({ channels: [CHANS[0], ...channels] }).buffer, cfg, IG)("youtube");
  };

  it("falls back to the exact name or display name, ignoring case", async () => {
    expect(await find([yt("y", "Gitrepos")])).toMatchObject({ id: "y" });
    expect(await find([yt("y", "UC123", { displayName: "GITREPOS" }), yt("z", "Gitrepos fans"), chan("t", "tiktok", "Gitrepos")])).toMatchObject({ id: "y" });
    // The handle wins while it is there.
    expect(await find([yt("y", "Gitrepos"), yt("h", "Other", { externalLink: "https://www.youtube.com/@gitrepos_si" })])).toMatchObject({ id: "h" });
  });

  it("still needs exactly one match, and the configured id", async () => {
    await expect(find([yt("y", "Gitrepos fans")])).rejects.toThrow(/found 0/);
    await expect(find([yt("y", "Gitrepos"), yt("z", "gitrepos")])).rejects.toThrow(/found 2/);
    await expect(find([yt("y", "Gitrepos")], "dddddddddddddddddddddddd")).rejects.toThrow(/config\/channels.json says d/);
  });

  it("TikTok has no name fallback; its id is set", async () => {
    await expect(channelFinder(fakeBuffer({ channels: [CHANS[0], chan("t", "tiktok", "Gitrepos")] }).buffer, config("live", "live"), IG)("tiktok")).rejects.toThrow(/found 0/);
    expect(parseChannelsConfig(channelsJson).tiktok).toMatchObject({ id: "6b2afd5b01be4a856cbb0a47" });
  });
});

describe("captions and titles", () => {
  const CAROUSEL = `Hook here: Alpha does things.\n\nBeta does more.\n\n${SOCIAL.cta}\n${SOCIAL.promo}\n\n#opensource #github #ai #developer #free`;

  it("swaps the LINK line and keeps the promo line and hashtags", () => {
    expect(withLinksLine(CAROUSEL)).toBe(CAROUSEL.replace(SOCIAL.cta, "All links: gitrepos.dpdns.org/latest"));
  });

  it("handles a reel's own keyword, a sentence inside a paragraph, and no prompt at all", () => {
    expect(withLinksLine("Zoom in, or ask the map a question. Comment MAP for the repo.\n\n#ai #github", "MAP")).toBe(`Zoom in, or ask the map a question. ${LINKS_LINE}\n\n#ai #github`);
    expect(withLinksLine("Hook.\n\nComment “LINK” and I'll send it!\n\n#ai")).toBe(`Hook.\n\n${LINKS_LINE}\n\n#ai`);
    expect(withLinksLine("Hook: nice tool.\n\n#ai #github")).toBe(`Hook: nice tool.\n\n${LINKS_LINE}\n\n#ai #github`);
    expect(withLinksLine("Leave a comment on any line. Hyperlinks work too.\n\nComment LINK for it.\n\n#ai")).toContain("Leave a comment on any line. Hyperlinks work too.");
    expect(() => withLinksLine("Comment below with LINK to get it.\n\n#ai")).toThrow(/still asks/);
  });

  it("without a LINK line, the links line goes above the hashtags however they are laid out", () => {
    const want = `Hook: nice tool.\n\n${LINKS_LINE}\n\n#ai #github`;
    expect(withLinksLine("Hook: nice tool.\n#ai #github")).toBe(want);
    expect(withLinksLine("Hook: nice tool. #ai #github")).toBe(want);
    expect(withLinksLine("Hook: nice tool.\n\n\n#ai #github")).toBe(want);
    expect(withLinksLine("Hook.\n\n#ai #github\n\n#rust")).toBe(`Hook.\n\n${LINKS_LINE}\n\n#ai #github\n\n#rust`);
    expect(withLinksLine("Hook.\n\n#ai #github\nMade by hand")).toBe(`Hook.\n\n${LINKS_LINE}\n\n#ai #github\nMade by hand`);
    expect(withLinksLine("Fixes issue #12 in C# code.")).toBe(`Fixes issue #12 in C# code.\n\n${LINKS_LINE}`);
    expect(channelText("youtube", "Hook: nice tool.\n#ai #github").text).toBe(`${want} #shorts`);
  });

  it("gitrepos_insta_008: the links line goes above the hashtags, also when Comment LINK is below them", () => {
    const hook = "Look up a teammate by voice instead of clicking through the directory. Freefall can enter the search for you, and lets you cancel or continue when a step needs confirmation.";
    const tags = "#opensource #github #ai #free #developer";
    const want = `${hook}\n\nAll links: gitrepos.dpdns.org/latest\n\n${tags}`;
    // As reported, and as it is in the reels log.
    for (const c of [`${hook}\n\n${tags}`, `${hook}\n\n${tags}\n\nComment LINK for the link.`]) {
      expect(withLinksLine(c, "LINK")).toBe(want);
      expect(channelText("tiktok", c, { keyword: "LINK" }).text).toBe(want);
      expect(channelText("youtube", c, { keyword: "LINK" }).text).toBe(`${want} #shorts`);
    }
    expect(withLinksLine("Hook.\n\n#ai #github\n\nComment LINK for it.\n\nMade by hand")).toBe(`Hook.\n\n${LINKS_LINE}\n\n#ai #github\n\nMade by hand`);
    expect(withLinksLine("Fixes issue #12\n\nComment LINK for it.\n\n#ai")).toBe(`Fixes issue #12\n\n${LINKS_LINE}\n\n#ai`);
  });

  it("YouTube: #shorts, no angle brackets, title of whole words up to 100", () => {
    const first = "The diagram nobody drew: Floorplan <maps> your codebase and draws an interactive picture of every part of it in plain English";
    const t = channelText("youtube", `${first}\n\nComment LINK for the repo.\n\n#opensource #github`);
    expect(t.text.endsWith("\n\n#opensource #github #shorts")).toBe(true);
    expect(t.text + t.title).not.toMatch(/[<>]/);
    expect(t.title.length).toBeLessThanOrEqual(100);
    expect(first.replace(/[<>]/g, "").startsWith(`${t.title} `)).toBe(true);
    expect(wholeWords("one two, three", 9)).toBe("one two");
    expect(wholeWords("short", 100)).toBe("short");
  });

  it("refuses a caption over the channel's limit", () => {
    const long = `${"word ".repeat(500)}\n\nComment LINK for it.`;
    expect(() => channelText("tiktok", long)).toThrow(/allows 2200/);
    expect(channelText("tiktok", long, { photos: true }).title.length).toBeLessThanOrEqual(90);
  });
});

describe("limits", () => {
  const t = (iso: string) => Date.parse(iso);
  it("never lets more than 2 fall inside any 24 hours", () => {
    const due = t("2026-12-22T20:42:00Z");
    expect(exceedsDailyMax([], due, 2)).toBe(false);
    expect(exceedsDailyMax([t("2026-12-21T20:42:00Z")], due, 2)).toBe(false); // the daily rhythm
    expect(exceedsDailyMax([t("2026-12-21T20:42:00Z"), t("2026-12-23T20:42:00Z")], due, 2)).toBe(false);
    expect(exceedsDailyMax([t("2026-12-21T21:00:00Z"), t("2026-12-22T10:00:00Z")], due, 2)).toBe(true);
    expect(exceedsDailyMax([t("2026-12-22T10:00:00Z"), t("2026-12-23T09:00:00Z")], due, 2)).toBe(true);
    expect(exceedsDailyMax([t("2026-12-20T20:42:00Z"), t("2026-12-21T10:00:00Z")], due, 2)).toBe(false);
    // Clocks go forward: yesterday's 20:42 was 23 hours ago, still only 2.
    expect(exceedsDailyMax([t("2027-03-27T20:42:00Z")], t("2027-03-28T19:42:00Z"), 2)).toBe(false);
    // Exactly 24 h apart is not "within 24 h": yesterday 20:42 + today 06:21 + today 20:42 is fine.
    expect(exceedsDailyMax([t("2026-12-21T20:42:00Z"), t("2026-12-22T06:21:00Z")], due, 2)).toBe(false);
    // Saturday and Sunday both with a morning reel.
    expect(exceedsDailyMax([t("2026-12-19T06:21:00Z"), t("2026-12-19T20:42:00Z")], t("2026-12-20T06:21:00Z"), 2)).toBe(false);
    expect(exceedsDailyMax([t("2026-12-19T20:42:00Z"), t("2026-12-20T06:21:00Z")], t("2026-12-20T20:42:00Z"), 2)).toBe(false);
    // A manual Short at noon already used one: the evening one would be a third.
    expect(exceedsDailyMax([t("2026-12-22T06:21:00Z"), t("2026-12-22T12:00:00Z")], due, 2)).toBe(true);
  });

  it("keeps cover and CTA when a carousel has to be cut", () => {
    expect(selectSlides([1, 2, 3, 4, 5], 4)).toEqual([1, 2, 3, 5]);
    expect(selectSlides([1, 2, 3], 35)).toEqual([1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// Carousels
// ---------------------------------------------------------------------------

const DAILY = "daily-2026-12-22-0621";
const T3H = "2026-12-22T03:30:00Z";
const caption = `Five good repos: Alpha does things.\n\n${SOCIAL.cta}\n${SOCIAL.promo}\n\n#opensource #github #ai #developer #free`;

async function withDaily(b: ReturnType<typeof fakeBuffer>, cfg = config("live", "live"), iso = T3H) {
  const s = setup(iso, b, cfg);
  await insertPost(s.db, { id: DAILY, kind: "daily", slotAt: new Date("2026-12-22T06:21:00Z"), status: "generated", caption, slideUrls: [1, 2, 3, 4, 5, 6, 7].map((n) => `https://img/${n}.png`), meta: { title: "Five good repos" } }, s.clock.now);
  await updatePost(s.db, DAILY, { status: "pushed", bufferIds: { [IG]: "ig1" } });
  const run = async (recheck: string | null = null, c = cfg) =>
    runCarouselChannels(s.deps(c), await postsBetween(s.db, new Date("2026-12-22T00:00:00Z"), new Date("2026-12-23T00:00:00Z")), { leadMs: 195 * MIN, recheck: async () => recheck, load });
  return { ...s, run, row: (n: ChannelName = "tiktok") => channelRow(s.db, DAILY, n) };
}

describe("carousels on TikTok", () => {
  it("go out as JPG photo posts at Instagram's time, once, and never to YouTube", async () => {
    const b = fakeBuffer();
    const s = await withDaily(b);
    const before = await getPost(s.db, DAILY);
    expect(await s.run()).toBe(0);
    expect(b.inputs).toEqual([
      {
        channelId: IDS.tiktok,
        text: caption.replace(SOCIAL.cta, LINKS_LINE),
        schedulingType: "automatic",
        needsApproval: false,
        mode: "customScheduled",
        dueAt: "2026-12-22T06:21:00.000Z",
        assets: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ image: { id: `a${n}` } })),
        metadata: { tiktok: { title: "Five good repos" } },
      },
    ]);
    expect(b.uploads.map((u) => u.name)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `${DAILY}-0${n}.jpg`));
    for (const u of b.uploads) expect((await sharp(u.bytes).metadata()).format).toBe("jpeg");
    // The last slide is TikTok's own, full size, not Instagram's.
    expect((await sharp(b.uploads[6].bytes).metadata()).height).toBe(1350);
    expect(await s.row()).toMatchObject({ status: "SCHEDULED", buffer_post_id: "p1", media: 7, attempts: 1 });
    expect(await s.row("youtube")).toBeNull();
    for (let i = 0; i < 3; i++) expect(await s.run()).toBe(0);
    expect(b.inputs).toHaveLength(1);
    expect(await getPost(s.db, DAILY)).toEqual(before); // Instagram's row is never touched
  });

  it("draft mode makes no Buffer call at all", async () => {
    const b = fakeBuffer();
    const s = await withDaily(b, config("draft", "draft"));
    expect(await s.run()).toBe(0);
    expect(b.calls()).toBe(0);
    expect(await s.row()).toBeNull();
  });

  it("still go out when Instagram's push failed, but not when skipped, post-now or too late", async () => {
    const failed = fakeBuffer();
    const s = await withDaily(failed);
    await updatePost(s.db, DAILY, { status: "failed", bufferIds: {} });
    expect(await s.run()).toBe(0);
    expect(failed.inputs).toHaveLength(1);

    const none = fakeBuffer();
    const k = await withDaily(none);
    await updatePost(k.db, DAILY, { status: "skipped" });
    expect(await k.run()).toBe(0);
    await updatePost(k.db, DAILY, { status: "pushed", meta: { postNow: { dueAt: "2026-12-22T06:21:00.000Z" } } });
    expect(await k.run()).toBe(0);
    await updatePost(k.db, DAILY, { status: "pushed", meta: {} });
    k.clock.now = new Date("2026-12-22T06:15:00Z");
    expect(await k.run()).toBe(0);
    expect(none.inputs).toHaveLength(0);
  });

  it("are deleted and flagged when Buffer would only notify, and not retried", async () => {
    const b = fakeBuffer({ stored: { schedulingType: "notification" } });
    const s = await withDaily(b);
    expect(await s.run()).toBe(1);
    expect(b.deleted).toEqual(["p1"]);
    expect(await s.row()).toMatchObject({ status: "NEEDS_REVIEW", note: expect.stringMatching(/not automatic publishing.*Deleted/) });
    await s.run();
    expect(b.inputs).toHaveLength(1);
  });

  it("an unclear create call is looked up, never repeated", async () => {
    for (const [how, end] of [["timeout-created", "SCHEDULED"], ["timeout", "CHECK"]] as const) {
      const b = fakeBuffer({ create: { [IDS.tiktok]: how } });
      const s = await withDaily(b);
      expect(await s.run()).toBe(1);
      expect((await s.row())!.status).toBe("CHECK");
      await s.run();
      expect((await s.row())!.status).toBe(end);
      expect(b.inputs).toHaveLength(1);
    }
  });

  it("retry a failure from before the create call; a missing channel is a problem, not a crash", async () => {
    const b = fakeBuffer({ uploadFails: 1 });
    const s = await withDaily(b);
    expect(await s.run()).toBe(1);
    expect((await s.row())!.status).toBe("FAILED");
    expect(await s.run()).toBe(0);
    expect(await s.row()).toMatchObject({ status: "SCHEDULED", attempts: 2, note: null });

    const m = await withDaily(fakeBuffer({ channels: [CHANS[0]] }));
    expect(await m.run()).toBe(1);
    expect(await m.row()).toMatchObject({ status: "FAILED", note: expect.stringMatching(/found 0/) });
    const p = await withDaily(fakeBuffer({ channels: [CHANS[0], { ...CHANS[1], isDisconnected: true }] }));
    expect(await p.run()).toBe(1);
    expect((await p.row())!.note).toMatch(/disconnected/);
  });

  it("are taken back when a repo is hidden, and by skip-post", async () => {
    const b = fakeBuffer();
    const s = await withDaily(b);
    await s.run();
    expect(await s.run("o1/r1: hidden")).toBe(0);
    expect(b.deleted).toEqual(["p1"]);
    expect(await s.row()).toMatchObject({ status: "SKIPPED", note: "removed: o1/r1: hidden" });
    expect(await s.run()).toBe(0);
    expect(b.inputs).toHaveLength(1);

    const k = fakeBuffer();
    const x = await withDaily(k);
    await x.run();
    const client = (bad: string[]) => ({ deletePost: async (id: string) => { if (bad.includes(id)) throw new Error("Buffer is down"); k.deleted.push(id); } }) as unknown as BufferClient;
    // Instagram's deletion fails: TikTok's still happens, and the error is reported.
    await expect(skipPost(x.db, DAILY, "wrong", client(["ig1"]), x.clock.now)).rejects.toThrow(/Buffer is down; tiktok: removed from Buffer/);
    expect(k.deleted).toEqual(["p1"]);
    expect(await skipPost(x.db, DAILY, "wrong", client([]), x.clock.now)).toMatch(/marked skipped/);
  });

  it("skip-post says so when TikTok's post can't be removed", async () => {
    const b = fakeBuffer({ deleteFails: true });
    const s = await withDaily(b);
    await s.run();
    await expect(removeFromChannels(s.db, b.buffer.client, DAILY, "x", s.clock.now)).rejects.toThrow(/could not be removed from tiktok/);
    expect((await s.row())!.status).toBe("SCHEDULED");
  });

  it("are read back after the slot: sent, error, or not sent in time", async () => {
    for (const [state, now, status, bad] of [
      [{ status: "sent", externalLink: "https://tiktok.com/x" }, "2026-12-22T06:51:00Z", "PUBLISHED", 0],
      [{ status: "error", error: { message: "token expired" } }, "2026-12-22T06:51:00Z", "ERROR", 1],
      [{ status: "scheduled" }, "2026-12-22T06:52:00Z", "ERROR", 1],
      [{ status: "sending" }, "2026-12-22T06:52:00Z", "SCHEDULED", 0],
    ] as const) {
      const b = fakeBuffer();
      const s = await withDaily(b);
      await s.run();
      Object.assign(b.posts.get("p1")!, state);
      s.clock.now = new Date(now);
      // Also followed up after a switch back to draft.
      expect(await settleChannels(s.deps(config("draft", "draft")), ["daily"])).toBe(bad);
      expect((await s.row())!.status).toBe(status);
    }
  });
});

describe("launch posts on TikTok", () => {
  it("are the live ones still ahead, with the launch's own time", async () => {
    const b = fakeBuffer();
    const s = setup("2026-12-22T14:00:00Z", b, config("live", "live"));
    const add = (id: string, mode: string, status: string, key: string) =>
      s.db.run("INSERT INTO launch_posts (id, mode, date_uk, slot_at, status, launch_key, company, product, title, source_url, source_label, caption, slide_urls, created_at, updated_at) VALUES (?, ?, ?, '2026-12-22T14:40:00.000Z', ?, ?, 'Claude', 'X', 'Claude just launched X', 'https://a.com/x', 'a.com', ?, ?, '', '')", [id, mode, `2026-12-2${key}`, status, key, `Claude just launched X: it is new.\n\nSource: https://a.com/x\n\n${SOCIAL.cta}\n${SOCIAL.promo}\n\n#ai`, JSON.stringify(["u1", "u2", "u3"])]);
    await add("launch-2026-12-22-x", "live", "SCHEDULED", "2");
    await add("launch-2026-12-22-y", "dry-run", "DRY_RUN", "3");
    // A related repo that may no longer be posted holds it back.
    await s.db.run(`UPDATE launch_posts SET repos = '[{"id":1,"fullName":"o/r"}]' WHERE id = 'launch-2026-12-22-x'`);
    expect(await runLaunchChannels(s.deps(), load, async () => 'o/r: content filter: "uncensored"')).toBe(0);
    expect(b.inputs).toHaveLength(0);
    const seen: unknown[] = [];
    const ok = async (repos: unknown) => (seen.push(repos), null);
    expect(await runLaunchChannels(s.deps(), load, ok)).toBe(0);
    expect(await runLaunchChannels(s.deps(), load, ok)).toBe(0);
    expect(seen).toEqual([[{ id: 1, fullName: "o/r" }]]);
    expect(b.inputs).toHaveLength(1);
    expect(b.inputs[0]).toMatchObject({ channelId: IDS.tiktok, dueAt: "2026-12-22T14:40:00.000Z", metadata: { tiktok: { title: "Claude just launched X" } } });
    expect(b.inputs[0].text).toContain(`Source: https://a.com/x\n\n${LINKS_LINE}\n${SOCIAL.promo}`);
  });
});

// ---------------------------------------------------------------------------
// Reels
// ---------------------------------------------------------------------------

const REEL_CAPTION = "The diagram nobody drew: Floorplan maps your codebase.\n\nComment LINK for the repo.\n\n#opensource #github";
const URL = "https://github.com/acme/floorplan";

/** Smallest file inspectMp4 accepts (as in tests/reels.test.ts). */
function mp4(): Buffer {
  const box = (type: string, ...p: Buffer[]) => {
    const h = Buffer.alloc(8);
    const body = Buffer.concat(p);
    h.writeUInt32BE(8 + body.length, 0);
    h.write(type, 4, "latin1");
    return Buffer.concat([h, body]);
  };
  const trak = (handler: string, codec: string, w: number, hh: number) => {
    const tkhd = Buffer.alloc(84);
    tkhd.writeUInt32BE(w * 65536, 76);
    tkhd.writeUInt32BE(hh * 65536, 80);
    const mdhd = Buffer.alloc(24);
    mdhd.writeUInt32BE(1000, 12);
    mdhd.writeUInt32BE(15_500, 16);
    const hdlr = Buffer.alloc(24);
    hdlr.write(handler, 8, "latin1");
    const stsd = Buffer.alloc(24);
    stsd.writeUInt32BE(1, 4);
    stsd.writeUInt32BE(16, 8);
    stsd.write(codec, 12, "latin1");
    return box("trak", box("tkhd", tkhd), box("mdia", box("mdhd", mdhd), box("hdlr", hdlr), box("minf", box("stbl", box("stsd", stsd)))));
  };
  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", trak("vide", "avc1", 1080, 1920), trak("soun", "mp4a", 0, 0)), box("mdat", Buffer.alloc(64))]);
}

function drive(over: Partial<LogRow> = {}): ReelsDeps["drive"] & { downloads: number } {
  const row = { folder: "gitrepos_insta_012", status: "READY", date_uk: "2026-12-22", slot: "evening", ready_at_utc: "2026-12-22T19:00:00Z", video_file: "reel.mp4", caption_file: "c.txt", link_file: "l.txt", caption: REEL_CAPTION, repo_url: URL, comment_keyword: "LINK", ig_post_id: "", tiktok_post_id: "", youtube_post_id: "", posted_at_utc: "", notes: "", rowNumber: 2, ...over } as LogRow;
  const d = { downloads: 0, log: async () => [row], reel: async () => (d.downloads++, { video: mp4(), videoName: "reel.mp4", caption: row.caption, link: row.repo_url }) };
  return d;
}

async function withReel(b: ReturnType<typeof fakeBuffer>, o: { iso?: string; cfg?: ChannelsConfig; ig?: "SCHEDULED" | "NEEDS_REVIEW" | "none-by-cutoff" | null; drive?: ReturnType<typeof drive> } = {}) {
  const s = setup(o.iso ?? "2026-12-22T19:40:00Z", b, o.cfg ?? config("live", "live"));
  const ig = o.ig === undefined ? "SCHEDULED" : o.ig;
  const base = { channelId: IG, mode: "live" as const, dateUk: "2026-12-22", slot: "evening" };
  if (ig === "none-by-cutoff") await insertRow(s.db, { ...base, folder: "none:2026-12-22:evening", status: "SKIPPED" }, s.clock.now);
  else if (ig) await insertRow(s.db, { ...base, folder: "gitrepos_insta_012", status: ig, slotAt: "2026-12-22T20:42:00.000Z", captionSha256: "x" }, s.clock.now);
  const dr = o.drive ?? drive();
  return { ...s, drive: dr, run: () => runReelChannels(s.deps(), REELS, dr), row: (n: ChannelName) => channelRow(s.db, "gitrepos_insta_012", n) };
}

describe("reels on YouTube and TikTok", () => {
  it("go to both at 20:42, once: a public Short and a video", async () => {
    const b = fakeBuffer();
    const s = await withReel(b);
    expect(await s.run()).toBe(0);
    const base = { schedulingType: "automatic", needsApproval: false, mode: "customScheduled", dueAt: "2026-12-22T20:42:00.000Z" };
    const text = REEL_CAPTION.replace("Comment LINK for the repo.", LINKS_LINE);
    expect(b.inputs).toEqual([
      { ...base, channelId: IDS.tiktok, text, assets: [{ video: { id: "a1" } }] },
      { ...base, channelId: IDS.youtube, text: `${text} #shorts`, assets: [{ video: { id: "a2" } }], metadata: { youtube: { type: "short", title: "The diagram nobody drew: Floorplan maps your codebase.", categoryId: "28", privacy: "public", madeForKids: false } } },
    ]);
    expect(await s.run()).toBe(0);
    expect(b.inputs).toHaveLength(2);
    expect(s.drive.downloads).toBe(1); // nothing left to do: Drive isn't read again
  });

  it("each channel stands alone, and Instagram's outcome doesn't matter", async () => {
    for (const [broken, fine] of [["tiktok", "youtube"], ["youtube", "tiktok"]] as const) {
      for (const ig of ["SCHEDULED", "NEEDS_REVIEW", null] as const) {
        const b = fakeBuffer({ create: { [IDS[broken]]: "reject" } });
        const s = await withReel(b, { ig });
        expect(await s.run()).toBe(1);
        expect((await s.row(broken))!.status).toBe("FAILED");
        expect((await s.row(fine))!.status).toBe("SCHEDULED");
        const journal = await s.db.all("SELECT status FROM reels_journal");
        expect(journal).toEqual(ig ? [{ status: ig }] : []);
      }
    }
  });

  it("only the live channel gets it", async () => {
    const b = fakeBuffer();
    const s = await withReel(b, { cfg: config("draft", "live") });
    expect(await s.run()).toBe(0);
    expect(b.inputs.map((i) => i.channelId)).toEqual([IDS.youtube]);
    expect(await s.row("tiktok")).toBeNull();
  });

  it("never posts a third Short within 24 h, or without knowing the count", async () => {
    const b = fakeBuffer();
    b.add(IDS.youtube, "2026-12-21T21:00:00.000Z");
    b.add(IDS.youtube, "2026-12-22T10:00:00.000Z", "scheduled");
    const s = await withReel(b, { cfg: config("draft", "live") });
    expect(await s.run()).toBe(1);
    expect(await s.row("youtube")).toMatchObject({ status: "SKIPPED", note: expect.stringMatching(/2 Shorts already within 24 h/) });
    const at = fakeBuffer({ atLimit: [IDS.youtube] });
    const l = await withReel(at, { cfg: config("draft", "live") });
    await l.run();
    expect((await l.row("youtube"))!.status).toBe("SKIPPED");
    const down = fakeBuffer({ limitDown: true });
    const d = await withReel(down, { cfg: config("draft", "live") });
    await d.run();
    expect((await d.row("youtube"))!.status).toBe("FAILED");
    for (const x of [b, at, down]) expect([x.inputs.length, x.uploads.length]).toEqual([0, 0]);
  });

  it("long-form videos uploaded with the YouTube API never count as Shorts", async () => {
    const b = fakeBuffer();
    b.add(IDS.youtube, "2026-12-21T20:42:00.000Z");
    b.add(IDS.youtube, "2026-12-22T10:00:00.000Z", "sent", { externalLink: "https://www.youtube.com/watch?v=LongForm123" });
    const s = await withReel(b, { cfg: config("draft", "live") });
    await s.db.run(
      "INSERT INTO longform_videos (id, mode, week, publish_at, status, youtube_id, attempts, created_at, updated_at) VALUES ('longform-2026-12-20', 'live', '2026-12-20', '2026-12-20T17:00:00.000Z', 'PUBLIC', 'LongForm123', 1, '2026-12-19T10:00:00.000Z', '2026-12-20T17:00:00.000Z')",
    );
    expect(await s.run()).toBe(0);
    expect((await s.row("youtube"))!.status).toBe("SCHEDULED");
  });

  it("ignores Buffer's meaningless limit 0, but respects a real limit and Buffer's own refusal", async () => {
    const zero = fakeBuffer({ atLimit: [IDS.youtube], limitReading: { limit: 0, sent: 0, scheduled: 0 } });
    const z = await withReel(zero, { cfg: config("draft", "live") });
    expect(await z.run()).toBe(0);
    expect((await z.row("youtube"))!.status).toBe("SCHEDULED");
    expect(z.lines.join("\n")).toMatch(/no usable daily limit.*counted ourselves/);
    const full = fakeBuffer({ atLimit: [IDS.youtube], limitReading: { limit: 2, sent: 2, scheduled: 0 } });
    const f = await withReel(full, { cfg: config("draft", "live") });
    expect(await f.run()).toBe(1);
    expect(await f.row("youtube")).toMatchObject({ status: "SKIPPED", note: expect.stringMatching(/daily limit is reached \(2 sent/) });
    const refused = fakeBuffer({ create: { [IDS.youtube]: "limit" } });
    const r = await withReel(refused, { cfg: config("draft", "live") });
    expect(await r.run()).toBe(1);
    expect(await r.row("youtube")).toMatchObject({ status: "SKIPPED", note: expect.stringMatching(/refused.*daily posting limit/) });
    expect(await r.run()).toBe(0); // not retried
    expect(refused.inputs).toHaveLength(1);
    expect(isLimitRefusal("Buffer refused it: LimitReachedError: You have reached the daily posting limit")).toBe(true);
    expect(isLimitRefusal("Buffer refused it: InvalidInputError: title is over the 100 character limit")).toBe(false);
  });

  it("morning and evening reels both go to YouTube on a Tuesday; a manual Short skips the later one", async () => {
    for (const manual of [false, true]) {
      const b = fakeBuffer();
      b.add(IDS.youtube, "2026-12-21T20:42:00.000Z"); // Monday's evening Short
      const s = setup("2026-12-22T04:10:00Z", b, config("draft", "live"));
      const base = { channelId: IG, mode: "live" as const, dateUk: "2026-12-22" };
      await insertRow(s.db, { ...base, slot: "morning", folder: "gitrepos_insta_011", status: "SCHEDULED", slotAt: "2026-12-22T06:21:00.000Z", captionSha256: "x" }, s.clock.now);
      expect(await runReelChannels(s.deps(), REELS, drive({ folder: "gitrepos_insta_011", slot: "morning" }))).toBe(0);
      expect(await channelRow(s.db, "gitrepos_insta_011", "youtube")).toMatchObject({ status: "SCHEDULED", slot_at: "2026-12-22T06:21:00.000Z" });
      s.clock.now = new Date("2026-12-22T19:40:00Z");
      for (const p of b.posts.values()) if (p.dueAt === "2026-12-22T06:21:00.000Z") p.status = "sent"; // the morning Short went out
      if (manual) b.add(IDS.youtube, "2026-12-22T12:00:00.000Z", "sent", { text: "by hand in Buffer" }); // added in Buffer by hand during the day
      await insertRow(s.db, { ...base, slot: "evening", folder: "gitrepos_insta_012", status: "SCHEDULED", slotAt: "2026-12-22T20:42:00.000Z", captionSha256: "y" }, s.clock.now);
      const bad = await runReelChannels(s.deps(), REELS, drive());
      const yt = await channelRow(s.db, "gitrepos_insta_012", "youtube");
      if (manual) {
        expect(bad).toBe(1);
        expect(yt).toMatchObject({ status: "SKIPPED", note: expect.stringMatching(/2 Shorts already within 24 h.*at 2026-12-22T06:21Z.*at 2026-12-22T12:00Z/) });
      } else {
        expect(bad).toBe(0);
        expect(yt).toMatchObject({ status: "SCHEDULED", slot_at: "2026-12-22T20:42:00.000Z" });
      }
    }
  });

  it("deletes a Short that Buffer stored as private or as a normal video", async () => {
    for (const metadata of [{ type: "short", privacy: "private", title: "The diagram nobody drew: Floorplan maps your codebase." }, { type: "regularVideo", privacy: "public", title: "" }]) {
      const b = fakeBuffer({ stored: { metadata } });
      const s = await withReel(b, { cfg: config("draft", "live") });
      expect(await s.run()).toBe(1);
      expect(b.deleted).toEqual(["p1"]);
      expect((await s.row("youtube"))!.status).toBe("NEEDS_REVIEW");
    }
  });

  it("never posts a late or unaccepted reel, or one outside the window", async () => {
    for (const o of [{ iso: "2026-12-22T20:27:00Z", ig: "none-by-cutoff" as const }, { iso: "2026-12-22T20:27:00Z", ig: null }, { iso: "2026-12-22T21:15:00Z" }, { iso: "2026-12-22T12:00:00Z", ig: null }]) {
      const b = fakeBuffer();
      const s = await withReel(b, o);
      expect(await s.run()).toBe(0);
      expect(b.inputs).toHaveLength(0);
    }
    // Accepted in time, but this run is just past the cutoff: still fine.
    const b = fakeBuffer();
    expect(await (await withReel(b, { iso: "2026-12-22T20:27:00Z" })).run()).toBe(0);
    expect(b.inputs).toHaveLength(2);
    // The log now names another reel than Instagram's.
    const other = fakeBuffer();
    expect(await (await withReel(other, { drive: drive({ folder: "gitrepos_insta_013" }) })).run()).toBe(1);
    expect(other.inputs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Draft test
// ---------------------------------------------------------------------------

describe("draft test", () => {
  const cfg = config("draft", "draft");
  const go = async (b: ReturnType<typeof fakeBuffer>, test: "tiktok-carousel" | "tiktok-reel" | "youtube-reel") => {
    const s = await withDaily(b, cfg);
    const ok = await runDraftTest(s.deps(), test, { load, drive: drive() });
    expect(await s.db.all("SELECT * FROM channel_posts")).toEqual([]);
    return { ok, out: s.lines.join("\n") };
  };

  it("makes one unscheduled draft, reads it back, deletes it and prints the channel id", async () => {
    for (const [test, id, media] of [["tiktok-carousel", IDS.tiktok, 7], ["tiktok-reel", IDS.tiktok, 1], ["youtube-reel", IDS.youtube, 1]] as const) {
      const b = fakeBuffer();
      const r = await go(b, test);
      expect(r.ok).toBe(true);
      expect(r.out).toContain(`channel id \`${id}\``);
      expect(b.inputs).toHaveLength(1);
      expect(b.inputs[0]).toMatchObject({ channelId: id, saveToDraft: true, mode: "addToQueue", schedulingType: "automatic" });
      expect(b.inputs[0].dueAt).toBeUndefined();
      expect(b.inputs[0].assets).toHaveLength(media);
      expect(b.deleted).toEqual(["p1"]);
      expect(b.posts.size).toBe(0);
    }
  });

  it("fails, and still cleans up, when the draft isn't as asked or the reply was lost", async () => {
    const wrong = fakeBuffer({ stored: { schedulingType: "notification" } });
    expect((await go(wrong, "tiktok-carousel")).ok).toBe(false);
    expect(wrong.deleted).toEqual(["p1"]);
    const lost = fakeBuffer({ create: { [IDS.youtube]: "timeout-created" } });
    expect((await go(lost, "youtube-reel")).ok).toBe(false);
    expect(lost.deleted).toEqual(["p1"]);
    const stuck = await go(fakeBuffer({ deleteFails: true }), "tiktok-reel");
    expect(stuck.ok).toBe(false);
    expect(stuck.out).toMatch(/could not be deleted.*by hand/);
    expect((await go(fakeBuffer({ channels: [CHANS[0]] }), "youtube-reel")).out).toMatch(/FAIL.*found 0/);
  });
});

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

describe("cron Worker: TikTok and YouTube", () => {
  const at = (s: string) => new Date(s);
  const row = (o: Partial<ChannelPostRow> = {}): ChannelPostRow => ({ id: "x", post_id: DAILY, channel: "tiktok", kind: "daily", date_uk: "2026-12-22", slot_at: "2026-12-22T06:21:00.000Z", status: "PUBLISHED", note: null, link: null, attempts: 1, updated_at: "2026-12-22T03:30:00.000Z", ...o });
  const msgs = (iso: string, rows: ChannelPostRow[], live: ChannelName[] = ["tiktok"], src: Parameters<typeof channelAlerts>[3] = []) => channelAlerts(at(iso), rows, live, src).map((a) => a.message);

  it("uses the same retry limits as the jobs", () => {
    expect([CHANNEL_MAX_ATTEMPTS, CHANNEL_STALE_MS]).toEqual([MAX_ATTEMPTS, STALE_MS]);
  });

  it("alerts on what went wrong, not on what was taken back or is still being retried", () => {
    const now = "2026-12-22T07:30:00Z";
    expect(msgs(now, [row()])).toEqual([]);
    expect(msgs(now, [row({ status: "SKIPPED", note: "removed: skip-post: x" })])).toEqual([]);
    expect(msgs(now, [row({ status: "SKIPPED", note: "limit" })])[0]).toMatch(/not posted: limit/);
    expect(msgs(now, [row({ status: "NEEDS_REVIEW", note: "only a reminder" })], [])[0]).toMatch(/NEEDS_REVIEW: only a reminder/);
    expect(msgs(now, [row({ status: "SCHEDULED" })])[0]).toMatch(/not confirmed sent/);
    expect(msgs("2026-12-22T07:00:00Z", [row({ status: "SCHEDULED" })])).toEqual([]);
    expect(msgs("2026-12-22T05:00:00Z", [row({ status: "FAILED" })])).toEqual([]);
    expect(msgs(now, [row({ status: "FAILED", note: "found 0" })])[0]).toMatch(/did not go out: found 0/);
  });

  it("alerts on a post a live channel never got, from its first post on", () => {
    const src = [{ post_id: "gitrepos_insta_012", kind: "reel", slot_at: "2026-12-22T20:42:00.000Z" }];
    const now = "2026-12-22T21:00:00Z";
    expect(msgs(now, [], ["tiktok"], src)).toEqual([]); // just switched to live
    expect(msgs(now, [row()], ["tiktok"], src)).toEqual(["tiktok gitrepos_insta_012: was never sent (the Instagram post was)"]);
    expect(msgs(now, [row()], [], src)).toEqual([]);
    const yt = row({ channel: "youtube", kind: "reel", post_id: "gitrepos_insta_011", slot_at: "2026-12-21T20:42:00.000Z" });
    expect(msgs(now, [yt], ["youtube"], [{ post_id: DAILY, kind: "daily", slot_at: "2026-12-22T06:21:00.000Z" }])).toEqual([]); // YouTube gets no carousels
  });

  it("keeps asking for today's reel until every live channel is settled", () => {
    const now = at("2026-12-22T19:50:00Z");
    const pending = (rows: ChannelPostRow[], live: ChannelName[] = ["tiktok", "youtube"]) => reelChannelsPending(now, rows, live, "2026-12-22T20:42:00.000Z");
    const r = (channel: ChannelName, o: Partial<ChannelPostRow> = {}) => row({ channel, kind: "reel", status: "SCHEDULED", slot_at: "2026-12-22T20:42:00.000Z", ...o });
    expect(pending([], [])).toBe(false);
    expect(pending([r("tiktok")])).toBe(true);
    expect(pending([r("tiktok"), r("youtube")])).toBe(false);
    expect(pending([r("tiktok"), r("youtube", { status: "FAILED" })])).toBe(true);
    expect(pending([r("tiktok"), r("youtube", { status: "FAILED", attempts: 5 })])).toBe(false);
    expect(pending([r("tiktok"), r("youtube", { status: "NEEDS_REVIEW" })])).toBe(false);
    // The morning reel's rows don't settle the evening slot.
    expect(pending([r("tiktok", { slot_at: "2026-12-22T06:21:00.000Z" }), r("youtube", { slot_at: "2026-12-22T06:21:00.000Z" })])).toBe(true);
  });

  it("checks the metadata fields of live channels only", () => {
    const base = bufferSchemaProblems(null).length;
    expect(bufferSchemaProblems(null, ["tiktok"])).toHaveLength(base + 1);
    expect(bufferSchemaProblems(null, ["youtube"])).toHaveLength(base + 5);
  });
});
