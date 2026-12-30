/** Long-form upload and teasers against fake YouTube and Buffer servers: never twice, never outside the mode. */
import { describe, expect, it } from "vitest";
import { parseChannelsConfig } from "@/lib/channels/config";
import channelsJson from "@/config/channels.json";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { LONGFORM, type LongMode } from "@/lib/longform/config";
import { followVideo, openVideos, publishVideo, type PublishDeps } from "@/lib/longform/publish";
import { claimVideo, getVideo, STALE_MS, teasersOf, updateVideo } from "@/lib/longform/store";
import { followTeasers, prepareTeasers, type TeaserDeps } from "@/lib/longform/teaser";
import { isoSeconds, Youtube } from "@/lib/longform/youtube";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { redact } from "@/lib/reels/redact";
import { BUFFER_URL, UPLOAD_URL } from "@/lib/social/buffer";
import { AT, evenTimings, makeScript, SUNDAY } from "./longform-fixture";

const MIN = 60_000;
const PUBLISH = new Date("2027-01-03T17:00:00Z");
const SIZE = 1000;
const CHUNK = 400;

type Fault = "refuse" | "cut" | "lost-answer" | "lost-answer-created";
interface FakeVideo {
  id: string;
  body: { snippet: { title: string; tags: string[] }; status: { privacyStatus: string; publishAt?: string } };
  privacy: string;
  publishAt?: string;
  upload: string;
}

/** Follows the resumable protocol closely enough to catch a wrong range or a second upload. */
function fakeYoutube(o: { fault?: Fault; handle?: string; thumb?: number; forcePrivate?: boolean } = {}) {
  const calls: string[] = [];
  const videos: FakeVideo[] = [];
  let session: { body: FakeVideo["body"]; have: number } | null = null;
  let cut = false;
  const st = { thumb: o.thumb ?? 200 };
  const create = () => {
    const b = session!.body;
    const v: FakeVideo = { id: `video-${String(videos.length + 1).padStart(5, "0")}`, body: b, privacy: b.status.privacyStatus, publishAt: o.forcePrivate ? undefined : b.status.publishAt, upload: "uploaded" };
    videos.push(v);
    return v;
  };
  const json = (x: unknown, status = 200, headers = {}) => new Response(JSON.stringify(x), { status, headers });
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(String(input));
    const h = new Headers(init.headers);
    if (u.host === "oauth2.googleapis.com") return json({ access_token: "ya29.secret-access", expires_in: 3600 });
    if (u.host === "up.googleapis.com") {
      const range = h.get("content-range")!;
      calls.push(`PUT ${range}`);
      if (range.startsWith("bytes */")) return o.fault?.startsWith("lost-answer") ? json({}, 503) : session!.have === SIZE ? json({ id: create().id }) : new Response(null, { status: 308, headers: session!.have ? { range: `bytes=0-${session!.have - 1}` } : {} });
      const [, from, to] = /bytes (\d+)-(\d+)\//.exec(range)!.map(Number);
      expect(from).toBe(session!.have);
      expect((init.body as Uint8Array).length).toBe(to - from + 1);
      if (o.fault === "cut" && from === CHUNK && !cut) {
        cut = true;
        session!.have += 100; // part of the chunk arrived
        throw new Error("socket hang up");
      }
      session!.have = to + 1;
      if (session!.have < SIZE) return new Response(null, { status: 308, headers: { range: `bytes=0-${to}` } });
      if (o.fault === "lost-answer-created") create();
      if (o.fault?.startsWith("lost-answer")) throw new Error("timed out");
      return json({ id: create().id });
    }
    calls.push(`${init.method ?? "GET"} ${u.pathname.replace(/^\/(upload\/)?youtube\/v3\//, "")}`);
    expect(h.get("authorization")).toBe("Bearer ya29.secret-access");
    if (u.pathname.endsWith("/upload/youtube/v3/videos")) {
      if (o.fault === "refuse") return json({ error: { message: "The request metadata is invalid.", errors: [{ reason: "invalidTitle" }] } }, 400);
      expect(h.get("x-upload-content-length")).toBe(String(SIZE));
      session = { body: JSON.parse(String(init.body)), have: 0 };
      return new Response(null, { status: 200, headers: { location: "https://up.googleapis.com/session-secret" } });
    }
    if (u.pathname.endsWith("/thumbnails/set")) return st.thumb === 200 ? json({}) : json({ error: { message: "no permission", errors: [{ reason: "forbidden" }] } }, st.thumb);
    if (u.pathname.endsWith("/channels")) return json({ items: [{ snippet: { customUrl: `@${o.handle ?? "gitrepos_si"}` }, contentDetails: { relatedPlaylists: { uploads: "UU" } } }] });
    if (u.pathname.endsWith("/playlistItems")) return json({ items: videos.map((v) => ({ contentDetails: { videoId: v.id } })) });
    const ids = u.searchParams.get("id")!.split(",");
    return json({
      items: videos
        .filter((v) => ids.includes(v.id))
        .map((v) => ({ id: v.id, snippet: v.body.snippet, status: { privacyStatus: v.privacy, publishAt: v.publishAt, uploadStatus: v.upload }, contentDetails: { duration: "PT10M30S" }, processingDetails: { processingStatus: "succeeded" } })),
    });
  };
  const youtube = new Youtube({ keys: { clientId: "id", clientSecret: "client-secret-value", refreshToken: "refresh-token-value" }, fetchImpl: fetchImpl as typeof fetch, sleep: async () => {}, chunk: CHUNK });
  return { youtube, calls, videos, st, uploads: () => calls.filter((c) => c === "POST videos").length };
}

async function setup(mode: LongMode, yt: ReturnType<typeof fakeYoutube> | null, start = AT) {
  const db = sqliteDb();
  applyMigrations(db);
  const clock = { now: start };
  const lines: string[] = [];
  const d: PublishDeps = { db, now: () => clock.now, youtube: yt?.youtube ?? null, cfg: LONGFORM, handle: "gitrepos_si", report: (l) => lines.push(l) };
  const key = { id: `longform-${SUNDAY}`, mode, week: SUNDAY, publishAt: PUBLISH };
  const row = (await claimVideo(db, key, start))!;
  const script = await makeScript();
  await updateVideo(db, row, { script: JSON.stringify(script), repos: '[{"id":1,"fullName":"owner1/tool-1"}]', family: "best", variant: "best-agents" }, start);
  const timings = evenTimings(script.segments.flatMap((s) => s.lines).length, 9);
  const files = { size: SIZE, read: async (a: number, b: number) => new Uint8Array(b - a), thumb: Buffer.from("jpg"), seconds: 630 };
  const fresh = async () => (await getVideo(db, key.id, mode))!;
  return {
    db, d, clock, lines, script, fresh,
    publish: async (recheck: () => Promise<string | null> = async () => null) => publishVideo(d, await fresh(), script, timings, files, recheck),
    follow: async (bad: string | null = null) => followVideo(d, await fresh(), { thumb: async () => Buffer.from("jpg"), recheck: async () => bad }),
  };
}

describe("upload", () => {
  it("dry run: no YouTube call at all", async () => {
    const yt = fakeYoutube();
    const t = await setup("dry-run", yt);
    expect(await t.publish()).toBe("RENDERED");
    expect(yt.calls).toEqual([]);
  });
  it("private: uploaded in chunks, private, without a publish time or subscribers told", async () => {
    const yt = fakeYoutube();
    const t = await setup("private", yt);
    expect(await t.publish()).toBe("UPLOADED");
    expect(yt.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT bytes 0-399/1000", "PUT bytes 400-799/1000", "PUT bytes 800-999/1000"]);
    expect(yt.videos[0]).toMatchObject({ privacy: "private", publishAt: undefined });
    expect(await t.fresh()).toMatchObject({ youtube_id: "video-00001", privacy: "private", duration_sec: 630, thumbnail: "set", problem: null });
  });
  it("live: scheduled for Sunday 17:00", async () => {
    const yt = fakeYoutube();
    const t = await setup("live", yt);
    expect(await t.publish()).toBe("UPLOADED");
    expect(yt.videos[0].body.status).toMatchObject({ privacyStatus: "private", publishAt: "2027-01-03T17:00:00.000Z" });
    expect((await t.fresh()).problem).toBeNull();
  });
  it("continues a broken upload where YouTube says it stopped", async () => {
    const yt = fakeYoutube({ fault: "cut" });
    const t = await setup("private", yt);
    expect(await t.publish()).toBe("UPLOADED");
    expect(yt.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT bytes 0-399/1000", "PUT bytes 400-799/1000", "PUT bytes */1000", "PUT bytes 500-899/1000", "PUT bytes 900-999/1000"]);
    expect(yt.videos).toHaveLength(1);
  });
  it("refused: FAILED, and a later run may try again", async () => {
    const t = await setup("private", fakeYoutube({ fault: "refuse" }));
    expect(await t.publish()).toBe("FAILED");
    expect((await t.fresh()).note).toContain("invalidTitle");
    expect(await claimVideo(t.db, { id: `longform-${SUNDAY}`, mode: "private", week: SUNDAY, publishAt: PUBLISH }, new Date(AT.getTime() + MIN))).not.toBeNull();
  });
  it("a refused upload carries YouTube's status, so a 4xx is known not to change on retry", async () => {
    const yt = fakeYoutube({ fault: "refuse" });
    const body = { snippet: { title: "t", description: "d", tags: [], categoryId: "28", defaultLanguage: "en", defaultAudioLanguage: "en" }, status: { privacyStatus: "public" as const, selfDeclaredMadeForKids: false as const, containsSyntheticMedia: false as const, embeddable: true as const, license: "youtube" as const }, paidProductPlacementDetails: { hasPaidProductPlacement: false as const } };
    expect(await yt.youtube.upload(body, SIZE, async (a, b) => new Uint8Array(b - a), { notify: true })).toMatchObject({ kind: "failed", status: 400, message: expect.stringContaining("invalidTitle") });
    expect(await fakeYoutube({ fault: "cut" }).youtube.upload(body, SIZE, async (a, b) => new Uint8Array(b - a), { notify: true })).toMatchObject({ kind: "uploaded" });
  });
  it("lost answer: CHECK, never uploaded again, found later by its tag", async () => {
    const yt = fakeYoutube({ fault: "lost-answer-created" });
    const t = await setup("live", yt);
    expect(await t.publish()).toBe("CHECK");
    expect(await claimVideo(t.db, { id: `longform-${SUNDAY}`, mode: "live", week: SUNDAY, publishAt: PUBLISH }, new Date(AT.getTime() + 24 * 60 * MIN), true)).toBeNull();
    expect(await t.follow()).toMatchObject({ status: "UPLOADED", youtube_id: "video-00001", thumbnail: "set", problem: null });
    expect(yt.uploads()).toBe(1);
  });
  it("lost answer and no such video: stays CHECK and says where to look", async () => {
    const yt = fakeYoutube({ fault: "lost-answer" });
    const t = await setup("live", yt);
    expect(await t.publish()).toBe("CHECK");
    expect(await t.follow()).toMatchObject({ status: "CHECK", problem: expect.stringContaining("YouTube Studio") });
    expect(yt.uploads()).toBe(1);
  });
  it("a run that died during the upload is looked up once it is stale", async () => {
    const yt = fakeYoutube();
    const t = await setup("live", yt);
    await updateVideo(t.db, await t.fresh(), { status: "IN_FLIGHT" }, AT);
    expect(await t.follow()).toMatchObject({ status: "IN_FLIGHT" });
    expect(yt.calls).toEqual([]);
    t.clock.now = new Date(AT.getTime() + STALE_MS + MIN);
    expect(await t.follow()).toMatchObject({ status: "CHECK" });
    expect(yt.uploads()).toBe(0);
  });
  it("already on the channel: taken over, not uploaded again", async () => {
    const yt = fakeYoutube();
    const t = await setup("live", yt);
    await t.publish();
    await updateVideo(t.db, await t.fresh(), { status: "WORKING", youtube_id: null }, AT);
    expect(await t.publish()).toBe("UPLOADED");
    expect(yt.uploads()).toBe(1);
  });
  it("only one of two runs uploads", async () => {
    const yt = fakeYoutube();
    const t = await setup("private", yt);
    await Promise.all([t.publish(), t.publish()]);
    expect(yt.uploads()).toBe(1);
  });
  it("not to another channel, not too late, not with a repo that is now hidden", async () => {
    const other = fakeYoutube({ handle: "someone" });
    const a = await setup("live", other);
    expect(await a.publish()).toBe("FAILED");
    expect((await a.fresh()).note).toContain("belong to @someone, not @gitrepos_si");
    const yt = fakeYoutube();
    const b = await setup("live", yt);
    b.clock.now = new Date(PUBLISH.getTime() - 10 * MIN);
    expect(await b.publish()).toBe("FAILED");
    const c = await setup("live", yt);
    expect(await c.publish(async () => "hidden since generation: a/b")).toBe("FAILED");
    expect(await c.fresh()).toMatchObject({ script: null, variant: null });
    expect(other.uploads() + yt.uploads()).toBe(0);
  });
  it("a refused thumbnail doesn't lose the video and is tried again", async () => {
    const yt = fakeYoutube({ thumb: 403 });
    const t = await setup("live", yt);
    expect(await t.publish()).toBe("UPLOADED");
    expect(await t.fresh()).toMatchObject({ thumbnail: "failed", note: expect.stringContaining("youtube.com/verify") });
    yt.st.thumb = 200;
    expect(await t.follow()).toMatchObject({ thumbnail: "set", note: null });
  });
  it("flags a video YouTube forced to private", async () => {
    const t = await setup("live", fakeYoutube({ forcePrivate: true }));
    await t.publish();
    expect((await t.fresh()).problem).toContain("forced the video to private");
  });
  it("no token in any report or stored note", async () => {
    const t = await setup("live", fakeYoutube({ fault: "lost-answer" }));
    await t.publish();
    expect(`${t.lines.join()}${JSON.stringify(await t.fresh())}`).not.toMatch(/secret|refresh-token/);
    expect(redact("x ya29.secret-access y refresh-token-value")).not.toMatch(/secret-access|refresh-token-value/);
  });
});

describe("follow-up", () => {
  it("public at its time; still private 10 minutes later is a problem, after two hours an error", async () => {
    const yt = fakeYoutube();
    const t = await setup("live", yt);
    await t.publish();
    t.clock.now = new Date(PUBLISH.getTime() + 5 * MIN);
    expect(await t.follow()).toMatchObject({ status: "UPLOADED", problem: null });
    t.clock.now = new Date(PUBLISH.getTime() + 15 * MIN);
    expect(await t.follow()).toMatchObject({ status: "UPLOADED", problem: expect.stringContaining("still has the video as private") });
    yt.videos[0].privacy = "public";
    expect(await t.follow()).toMatchObject({ status: "PUBLIC", problem: null });
    expect(await openVideos(t.db, t.clock.now)).toEqual([]);
  });
  it("before its time it reports a repo that can't be shown any more, and a video YouTube rejected", async () => {
    const yt = fakeYoutube();
    const t = await setup("live", yt);
    await t.publish();
    expect(await t.follow("a/b: spam")).toMatchObject({ status: "UPLOADED", problem: expect.stringContaining("a/b: spam") });
    yt.videos[0].upload = "rejected";
    expect(await t.follow()).toMatchObject({ status: "ERROR", problem: expect.stringContaining("rejected") });
  });
  it("durations", () => expect([isoSeconds("PT10M5S"), isoSeconds("PT1H"), isoSeconds("P0D"), isoSeconds(undefined)]).toEqual([605, 3600, 0, null]));
});

// ---------------------------------------------------------------------------

const IG = "aaaaaaaaaaaaaaaaaaaaaaaa";
const TT = "bbbbbbbbbbbbbbbbbbbbbbbb";
type Post = { id: string; channelId: string; text: string; status: string; schedulingType: string; dueAt: string; assets: { id: string }[]; type: string | null; externalLink: string | null };

function fakeBuffer(o: { lose?: boolean; atLimit?: boolean; others?: { channelId: string; dueAt: string }[]; queued?: number } = {}) {
  const inputs: { channelId: string; text: string; dueAt: string; mode: string; metadata?: { instagram?: { type: string } } }[] = [];
  const other = (channelId: string, dueAt: string, i: number): Post => ({ id: `other${i}`, channelId, text: "theirs", status: "scheduled", schedulingType: "automatic", dueAt, assets: [], type: "post", externalLink: null });
  const posts: Post[] = [...(o.others ?? []).map((x, i) => other(x.channelId, x.dueAt, i)), ...Array.from({ length: o.queued ?? 0 }, (_, i) => other(IG, "2027-01-09T10:00:00.000Z", 100 + i))];
  const deleted: string[] = [];
  let assets = 0;
  const st = { lose: !!o.lose };
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
    if (url === UPLOAD_URL) return new Response(JSON.stringify({ id: `asset${++assets}`, status: "ready" }), { status: 201 });
    expect(url).toBe(BUFFER_URL);
    const { query, variables } = JSON.parse(String(init!.body));
    if (query.includes("organizations")) return ok({ account: { organizations: [{ id: "org" }] } });
    const ch = (id: string, service: string, name: string) => ({ id, name, service, type: "business", displayName: name, externalLink: null, isDisconnected: false, isLocked: false, isQueuePaused: false });
    if (query.includes("channels(")) return ok({ channels: [ch(IG, "instagram", "gitrepos.si"), ch(TT, "tiktok", "gitrepos.si")] });
    if (query.includes("dailyPostingLimits")) return ok({ dailyPostingLimits: [{ channelId: variables.input.channelIds[0], isAtLimit: !!o.atLimit, limit: 10, scheduled: 10, sent: 0 }] });
    if (query.includes("deletePost")) return (deleted.push(variables.input.id), ok({ deletePost: { __typename: "DeletePostSuccess", id: variables.input.id } }));
    if (query.includes("createPost")) {
      const i = variables.input;
      inputs.push(i);
      posts.push({ id: `p${inputs.length}`, channelId: i.channelId, text: i.text, status: "scheduled", schedulingType: i.schedulingType, dueAt: i.dueAt, assets: i.assets.map((a: { video: { id: string } }) => a.video), type: i.metadata?.instagram?.type ?? null, externalLink: null });
      if (st.lose) throw new Error("timed out");
      return ok({ createPost: { __typename: "PostActionSuccess", post: { id: `p${inputs.length}` } } });
    }
    if (query.includes("posts(")) {
      const f = variables.input.filter as { channelIds: string[]; status: string[]; dueAt?: { start: string; end: string } };
      const hit = posts.filter((p) => f.channelIds.includes(p.channelId) && f.status.includes(p.status) && (!f.dueAt || (Date.parse(p.dueAt) >= Date.parse(f.dueAt.start) && Date.parse(p.dueAt) <= Date.parse(f.dueAt.end))));
      return ok({ posts: { edges: hit.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } } });
    }
    const p = posts.find((x) => x.id === variables.input.id);
    return ok({ post: p ? { ...p, metadata: p.type ? { type: p.type } : null } : null });
  };
  return { buffer: new ReelBuffer({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }), inputs, posts, deleted, st, assets: () => assets };
}

describe("teasers", () => {
  const channels = (tiktok: "draft" | "live" = "live") => parseChannelsConfig({ ...channelsJson, tiktok: { ...channelsJson.tiktok, mode: tiktok, id: null }, youtube: { ...channelsJson.youtube, mode: "draft" } });
  async function start(b: ReturnType<typeof fakeBuffer>, mode: LongMode = "live", tiktok: "draft" | "live" = "live") {
    const t = await setup(mode, null);
    const d: TeaserDeps = { db: t.db, now: () => t.clock.now, sleep: async () => {}, buffer: b.buffer, cfg: LONGFORM, channels: channels(tiktok), instagramId: IG, report: (l) => t.lines.push(l) };
    await prepareTeasers(d, await t.fresh(), t.script, Buffer.from("mp4"), "gitrepos_si");
    const at = async (hm: string, status: "UPLOADED" | "PUBLIC" = "PUBLIC") => {
      t.clock.now = new Date(`2027-01-03T${hm}:00Z`);
      await updateVideo(t.db, await t.fresh(), { status }, t.clock.now);
      return followTeasers(d, await t.fresh());
    };
    return { ...t, at, rows: () => teasersOf(t.db, `longform-${SUNDAY}`) };
  }

  it("the clip is stored on Saturday, but no post exists until the video is public", async () => {
    const b = fakeBuffer();
    const t = await start(b);
    expect(b.assets()).toBe(2);
    await t.at("17:05", "UPLOADED");
    expect(b.inputs).toEqual([]);
    expect((await t.rows()).map((r) => r.status)).toEqual(["READY", "READY"]);
    expect(await t.at("17:10")).toBe(0);
    expect(b.inputs.map((i) => [i.channelId, i.dueAt])).toEqual([[IG, "2027-01-03T17:30:00.000Z"], [TT, "2027-01-03T17:30:00.000Z"]]);
    expect(b.inputs[0].metadata?.instagram?.type).toBe("reel");
    expect(b.inputs[0].text).toContain("Comment LINK for every link.");
    expect(b.inputs[1].text).toContain("All links: gitrepos.dpdns.org/latest");
    expect((await t.rows()).map((r) => r.status)).toEqual(["SCHEDULED", "SCHEDULED"]);
  });
  it("never posted twice; confirmed sent afterwards", async () => {
    const b = fakeBuffer();
    const t = await start(b);
    for (const hm of ["17:10", "17:20", "17:25"]) await t.at(hm);
    expect(b.inputs).toHaveLength(2);
    for (const p of b.posts) Object.assign(p, { status: "sent", externalLink: `https://x/${p.id}` });
    expect(await t.at("18:01")).toBe(0);
    expect((await t.rows()).map((r) => [r.status, r.link])).toEqual([["PUBLISHED", "https://x/p1"], ["PUBLISHED", "https://x/p2"]]);
  });
  it("a lost answer is looked up, not repeated", async () => {
    const b = fakeBuffer({ lose: true });
    const t = await start(b);
    await t.at("17:10");
    expect((await t.rows()).map((r) => r.status)).toEqual(["CHECK", "CHECK"]);
    b.st.lose = false;
    await t.at("17:20");
    expect((await t.rows()).map((r) => r.status)).toEqual(["SCHEDULED", "SCHEDULED"]);
    expect(b.inputs).toHaveLength(2);
  });
  it("moves for another post on that channel and never touches it", async () => {
    const b = fakeBuffer({ others: [{ channelId: IG, dueAt: "2027-01-03T17:40:00.000Z" }] });
    const t = await start(b);
    await t.at("17:10");
    expect(b.inputs.map((i) => i.dueAt)).toEqual(["2027-01-03T18:10:00.000Z", "2027-01-03T17:30:00.000Z"]);
    expect(b.deleted).toEqual([]);
    expect(b.posts[0]).toMatchObject({ id: "other0", dueAt: "2027-01-03T17:40:00.000Z", status: "scheduled" });
  });
  it("respects Buffer's daily limit and queue, and gives up after 19:00", async () => {
    for (const o of [{ atLimit: true }, { queued: 10 }]) {
      const b = fakeBuffer(o);
      const t = await start(b);
      await t.at("17:10");
      expect(b.inputs.some((i) => i.channelId === IG)).toBe(false);
      const ig = async () => (await t.rows()).find((r) => r.channel === "instagram")!;
      expect((await ig()).status).toBe("READY");
      expect(await t.at("19:01")).toBeGreaterThan(0);
      expect(await ig()).toMatchObject({ status: "SKIPPED", note: expect.stringMatching(/limit|queue/) });
    }
  });
  it("only for live videos, and TikTok only when that channel is live", async () => {
    const p = fakeBuffer();
    expect(await (await start(p, "private")).rows()).toEqual([]);
    expect(p.assets()).toBe(0);
    expect((await (await start(fakeBuffer(), "live", "draft")).rows()).map((r) => r.channel)).toEqual(["instagram"]);
  });
});
