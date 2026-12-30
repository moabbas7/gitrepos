/**
 * The carousel job's moving parts against the real schema (node:sqlite) and a mocked Buffer API:
 * storing posts, the repeat history, re-checks before pushing, Buffer payloads and rollback,
 * skip-post, and the slide-image branch.
 */
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { BufferClient, pushToChannels, UPLOAD_URL } from "@/lib/social/buffer";
import { ukDay } from "@/lib/social/schedule";
import { getPost, insertPost, postedHistory, updatePost } from "@/lib/social/store";
import { draftTest, postNow, recheckReason, settleOutcome, skipPost } from "../jobs/social";
import { addPostImages, downloadSlides, expiredPosts, slideUrl, waitForUrls } from "../jobs/lib/social-branch";
import { cumulativeSpark, dailyOrder, windowGain } from "../jobs/lib/social-data";
import type { MetaCache } from "../jobs/lib/types";

const NOW = new Date("2026-12-14T03:00:00Z");

function db() {
  const d = sqliteDb();
  applyMigrations(d);
  return d;
}

async function addRepo(d: ReturnType<typeof db>, id: number, over: Record<string, string | number | null> = {}) {
  const row: Record<string, string | number | null> = {
    id,
    owner: `o${id}`,
    name: `r${id}`,
    full_name: `o${id}/r${id}`,
    description: "Syncs your notes across devices and works offline",
    stars: 1000,
    is_spam: 0,
    updated_at: NOW.toISOString(),
    ...over,
  };
  const cols = Object.keys(row);
  await d.run(`INSERT INTO repos (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => row[c]));
}

const freshCache = (ids: number[], score = 0): MetaCache =>
  Object.fromEntries(ids.map((id) => [id, { id, spam: { checkedAt: NOW.toISOString(), level: score >= 4 ? "review" : "ok", score, signals: [] } }])) as unknown as MetaCache;

describe("social_posts store", () => {
  it("inserts a slot once, updates with a status guard, and feeds the repeat history", async () => {
    const d = db();
    const p = { id: "daily-2026-12-14-0621", kind: "daily" as const, slotAt: new Date("2026-12-14T06:21:00Z"), status: "generated" as const, repos: [{ id: 1, fullName: "o1/r1" }], caption: "c", copySource: "template" as const };
    expect(await insertPost(d, p, NOW)).toBe(true);
    expect(await insertPost(d, { ...p, caption: "other" }, NOW)).toBe(false);
    expect((await getPost(d, p.id))!.caption).toBe("c");

    expect(await updatePost(d, p.id, { status: "pushed", bufferIds: { ch: "b1" } }, { expect: ["generated"] })).toBe(true);
    expect(await updatePost(d, p.id, { status: "pushed" }, { expect: ["generated"] })).toBe(false); // already moved on
    expect((await getPost(d, p.id))!.bufferIds).toEqual({ ch: "b1" });

    await insertPost(d, { id: "daily-2026-12-13-2027", kind: "daily", slotAt: new Date("2026-12-13T20:27:00Z"), status: "skipped", repos: [{ id: 9, fullName: "o9/r9" }] }, NOW);
    const h = await postedHistory(d, new Date("2026-12-14T20:27:00Z"), 14, ukDay);
    expect(h.map((x) => x.repoId)).toEqual([1]); // skipped posts don't count as posted
    expect(h[0].ukDay).toBe("2026-12-14");
  });

  it("rejects unknown statuses and kinds", async () => {
    const d = db();
    await expect(insertPost(d, { id: "x", kind: "daily", slotAt: NOW, status: "weird" as never })).rejects.toThrow();
    await expect(insertPost(d, { id: "x", kind: "monthly" as never, slotAt: NOW, status: "generated" })).rejects.toThrow();
  });
});

describe("re-check before pushing", () => {
  it("blocks a post whose repo was hidden, blocklisted, rescored or never scored", async () => {
    const d = db();
    for (const id of [1, 2, 3]) await addRepo(d, id);
    const repos = [1, 2, 3].map((id) => ({ id, fullName: `o${id}/r${id}` }));
    const data = { hist: {}, cache: freshCache([1, 2, 3]) };
    expect(await recheckReason(d, data, null, repos, NOW)).toBeNull();

    await d.run("INSERT INTO repo_blocklist (full_name, repo_id, action, reason, created_at) VALUES ('o2/r2', 2, 'hide', 'lure', ?)", [NOW.toISOString()]);
    expect(await recheckReason(d, data, null, repos, NOW)).toMatch(/hidden since generation: o2\/r2/);

    await d.run("DELETE FROM repo_blocklist");
    await d.run("UPDATE repos SET is_spam = 1 WHERE id = 3");
    expect(await recheckReason(d, data, null, repos, NOW)).toMatch(/o3\/r3/);

    await d.run("UPDATE repos SET is_spam = 0 WHERE id = 3");
    expect(await recheckReason(d, { hist: {}, cache: { ...freshCache([1, 2]), ...freshCache([3], 4) } }, null, repos, NOW)).toMatch(/o3\/r3: spam score 4/);
    expect(await recheckReason(d, { hist: {}, cache: freshCache([1, 2]) }, null, repos, NOW)).toMatch(/o3\/r3: no fresh spam verdict/);
    const stale = { 3: { id: 3, spam: { checkedAt: "2026-11-01T00:00:00Z", level: "ok", score: 0, signals: [] } } } as unknown as MetaCache;
    expect(await recheckReason(d, { hist: {}, cache: { ...freshCache([1, 2]), ...stale } }, null, repos, NOW)).toMatch(/no fresh spam verdict/);
  });

  it("applies the content filter again: the 2026-12-22 adult generator is refused, the OPPO port isn't", async () => {
    const d = db();
    await addRepo(d, 1, { owner: "kesnsandi", name: "Uncensored-AI-Image-Video-Generator", full_name: "kesnsandi/uncensored-ai-image-video-generator", description: "Uncensored AI image & video generator for adults (18+)." });
    await addRepo(d, 2, { owner: "GuangYiDing", name: "OPPO-Pad-Mini-macOS-Release", full_name: "guangyiding/oppo-pad-mini-macos-release", description: "Native macOS 27.3 on OPPO Pad Mini with iPadOS-grade touch UX, boot images & dual-boot guides" });
    const data = { hist: {}, cache: freshCache([1, 2]) };
    const oppo = { id: 2, fullName: "GuangYiDing/OPPO-Pad-Mini-macOS-Release" };
    expect(await recheckReason(d, data, null, [oppo], NOW)).toBeNull();
    expect(await recheckReason(d, data, null, [oppo, { id: 1, fullName: "kesnsandi/Uncensored-AI-Image-Video-Generator" }], NOW)).toBe('kesnsandi/Uncensored-AI-Image-Video-Generator: content filter: "uncensored"');
  });

  it("an 'allow' entry lets a hand-checked repo through", async () => {
    const d = db();
    await addRepo(d, 1);
    await d.run("INSERT INTO repo_blocklist (full_name, repo_id, action, reason, created_at) VALUES ('o1/r1', 1, 'allow', 'checked', ?)", [NOW.toISOString()]);
    expect(await recheckReason(d, { hist: {}, cache: {} }, null, [{ id: 1, fullName: "o1/r1" }], NOW)).toBeNull();
  });
});

describe("candidate data", () => {
  it("orders by Trending Today, then tops up from Trending Week", async () => {
    const d = db();
    const ins = (period: string, ids: number[]) =>
      d.run("INSERT INTO rankings (list_type, period, language, payload, item_count, computed_at) VALUES ('trending', ?, 'all', ?, ?, ?)", [period, JSON.stringify(ids.map((id) => ({ id }))), ids.length, NOW.toISOString()]);
    await ins("today", [3, 1]);
    await ins("week", [1, 7, 3, 8]);
    expect(await dailyOrder(d)).toEqual([3, 1, 7, 8]);
  });

  it("window gains and the cumulative recap spark come from star history", () => {
    const t = (iso: string) => Date.parse(iso) / 1000;
    const pts = [
      [t("2026-12-12T00:00:00Z"), 100],
      [t("2026-12-15T00:00:00Z"), 400],
      [t("2026-12-18T07:00:00Z"), 1000],
    ] as never;
    const from = new Date("2026-12-12T00:00:00Z");
    const to = new Date("2026-12-18T07:00:00Z");
    expect(windowGain(pts, from, to)).toBe(900);
    const s = cumulativeSpark(pts, from, to);
    expect(s[0]).toBe(0);
    expect(s.at(-1)).toBe(900);
    for (let i = 1; i < s.length; i++) expect(s[i]).toBeGreaterThanOrEqual(s[i - 1]); // never dips
  });
});

// ---------------------------------------------------------------------------
// Buffer (mocked GraphQL)
// ---------------------------------------------------------------------------

const SCHEMA = {
  CreatePostInput: { inputFields: ["text!", "channelId!", "schedulingType!", "mode!", "dueAt", "assets!", "metadata", "needsApproval", "saveToDraft"].map(f) },
  ImageAssetInput: { inputFields: ["id", "metadata"].map(f) },
  InstagramPostMetadataInput: { inputFields: ["type!", "shouldShareToFeed!", "firstComment"].map(f) },
  TikTokPostMetadataInput: { inputFields: ["title", "isAiGenerated"].map(f) },
};
function f(s: string) {
  return { name: s.replace("!", ""), type: { kind: s.endsWith("!") ? "NON_NULL" : "SCALAR" } };
}

type MockPost = { id: string; status: string; schedulingType: string; dueAt: string | null; externalLink?: string | null; error?: { message: string } | null; assets: { id: string }[] };

function bufferMock(opts: { failOn?: string; deleteMsg?: string; readBack?: Partial<MockPost>; schema?: typeof SCHEMA } = {}) {
  const created: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const uploads: string[] = [];
  const posts = new Map<string, MockPost>();
  let n = 0;
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
    if (url === UPLOAD_URL) {
      const name = Buffer.from(String((init!.headers as Record<string, string>)["Upload-Metadata"]).split(",")[0].split(" ")[1], "base64").toString();
      uploads.push(name);
      return new Response(JSON.stringify({ id: `asset-${uploads.length}`, status: "ready" }), { status: 201 });
    }
    const { query, variables } = JSON.parse(String(init!.body)) as { query: string; variables: { input: Record<string, unknown> } };
    if (query.includes("__type(")) return ok(opts.schema ?? SCHEMA);
    if (query.includes("createPost")) {
      if (opts.failOn && variables.input.channelId === opts.failOn) return ok({ createPost: { __typename: "InvalidInputError", message: "Too many images" } });
      created.push(variables.input);
      const id = `p${++n}`;
      const i = variables.input as { saveToDraft?: boolean; dueAt?: string; schedulingType?: string; assets: { image: { id: string } }[] };
      posts.set(id, { id, status: i.saveToDraft ? "draft" : "scheduled", schedulingType: i.schedulingType ?? "notification", dueAt: i.dueAt ?? null, assets: i.assets.map((x) => ({ id: x.image.id })), ...opts.readBack });
      return ok({ createPost: { __typename: "PostActionSuccess", post: { id } } });
    }
    if (query.includes("deletePost")) {
      deleted.push(String(variables.input.id));
      return ok({ deletePost: opts.deleteMsg ? { __typename: "NotFoundError", message: opts.deleteMsg } : { __typename: "DeletePostSuccess", id: variables.input.id } });
    }
    if (query.includes("post(input")) return ok({ post: posts.get(String(variables.input.id)) ?? null });
    if (query.includes("organizations")) return ok({ account: { organizations: [{ id: "org1", name: "Me" }] } });
    if (query.includes("channels")) return ok({ channels: [{ id: "ig1", name: "gitrepos.si", service: "instagram" }, { id: "tt1", name: "gitrepos", service: "tiktok" }] });
    return new Response("{}", { status: 400 });
  });
  const client = new BufferClient({ apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
  return { client, created, deleted, uploads, posts, fetchImpl };
}

const PNG = (k: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([k])]);
const post = {
  text: "Caption",
  dueAt: new Date("2026-12-14T06:21:00Z"),
  images: [PNG(1), PNG(2)],
  title: "5 GitHub repos worth a look today",
  altTexts: ["Cover", "Repo 1"],
  name: "daily-2026-12-14-0621",
};

describe("Buffer client", () => {
  it("uploads the slides once per organization and attaches them by asset id (Buffer dropped image URLs)", async () => {
    const { client, created, uploads } = bufferMock();
    const ids = await pushToChannels(client, [{ id: "ig1", service: "instagram" }, { id: "tt1", service: "tiktok" }], post);
    expect(ids).toEqual({ ig1: "p1", tt1: "p2" });
    expect(uploads).toEqual(["daily-2026-12-14-0621-01.png", "daily-2026-12-14-0621-02.png"]);
    expect(created[0]).toMatchObject({
      text: "Caption",
      channelId: "ig1",
      mode: "customScheduled",
      schedulingType: "automatic",
      dueAt: "2026-12-14T06:21:00.000Z",
      metadata: { instagram: { type: "post", shouldShareToFeed: true } },
    });
    expect(created[0].assets).toEqual([{ image: { id: "asset-1", metadata: { altText: "Cover" } } }, { image: { id: "asset-2", metadata: { altText: "Repo 1" } } }]);
    expect(created[1].assets).toEqual(created[0].assets);
    expect(created[1].metadata).toEqual({ tiktok: { title: post.title } });
  });

  it("refuses to push when Buffer's schema has no image id (the 14 Dec change, the other way round)", async () => {
    const schema = structuredClone(SCHEMA);
    schema.ImageAssetInput.inputFields = ["url", "metadata"].map(f);
    const { client, created } = bufferMock({ schema });
    await expect(pushToChannels(client, [{ id: "ig1", service: "instagram" }], post)).rejects.toThrow(/ImageAssetInput has no "id"/);
    expect(created).toEqual([]);
  });

  it("rolls back channels already created when a later one fails", async () => {
    const { client, deleted } = bufferMock({ failOn: "tt1" });
    await expect(pushToChannels(client, [{ id: "ig1", service: "instagram" }, { id: "tt1", service: "tiktok" }], post)).rejects.toThrow(/Too many images/);
    expect(deleted).toEqual(["p1"]);
  });

  it("deletes a post Buffer accepted but won't publish automatically, at the slot, with every slide", async () => {
    const cases: [Partial<MockPost>, RegExp][] = [
      [{ schedulingType: "notification" }, /not automatic publishing/],
      [{ dueAt: "2026-12-14T07:21:00.000Z" }, /dueAt is not 2026-12-14T06:21/],
      [{ assets: [{ id: "asset-1" }] }, /1 of 2 images attached/],
      [{ status: "draft" }, /not scheduled/],
    ];
    for (const [readBack, why] of cases) {
      const { client, deleted } = bufferMock({ readBack });
      await expect(pushToChannels(client, [{ id: "ig1", service: "instagram" }], post)).rejects.toThrow(why);
      expect(deleted).toEqual(["p1"]);
    }
  });

  it("reads back a draft (draft test): saveToDraft, no dueAt, never scheduled", async () => {
    const { client, created } = bufferMock();
    await pushToChannels(client, [{ id: "ig1", service: "instagram" }], { ...post, dueAt: null });
    expect(created[0]).toMatchObject({ mode: "addToQueue", saveToDraft: true });
    expect(created[0]).not.toHaveProperty("dueAt");
  });

  it("refuses to guess when the schema requires a field we don't set", async () => {
    const schema = structuredClone(SCHEMA);
    schema.CreatePostInput.inputFields.push(f("organizationId!"));
    const { client } = bufferMock({ schema });
    await expect(client.buildInput({ channel: { id: "ig1", service: "instagram" }, text: "x", dueAt: post.dueAt, assetIds: ["a"], title: "", altTexts: [] })).rejects.toThrow(/organizationId/);
  });

  it("reports a bad key clearly and retries a rate limit", async () => {
    const bad = new BufferClient({ apiKey: "k", fetchImpl: (async () => new Response("", { status: 401 })) as unknown as typeof fetch });
    await expect(bad.channels()).rejects.toThrow(/API key/);
    let calls = 0;
    const limited = new BufferClient({
      apiKey: "k",
      sleep: async () => {},
      fetchImpl: (async () =>
        ++calls === 1
          ? new Response("", { status: 429, headers: { "retry-after": "1" } })
          : new Response(JSON.stringify({ data: { account: { organizations: [] } } }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(await limited.channels()).toEqual([]);
    expect(calls).toBe(2);
  });
});

describe("skip-post", () => {
  it("deletes a pushed post from every Buffer channel and marks it skipped", async () => {
    const d = db();
    await insertPost(d, { id: "daily-2026-12-14-0621", kind: "daily", slotAt: new Date("2026-12-14T06:21:00Z"), status: "generated" }, NOW);
    await updatePost(d, "daily-2026-12-14-0621", { status: "pushed", bufferIds: { ig1: "p1", tt1: "p2" } });
    const { client, deleted } = bufferMock();
    const msg = await skipPost(d, "daily-2026-12-14-0621", "wrong repo", client, NOW);
    expect(deleted).toEqual(["p1", "p2"]);
    expect(msg).toMatch(/removed from Buffer/);
    const row = await getPost(d, "daily-2026-12-14-0621");
    expect(row!.status).toBe("skipped");
    expect(row!.error).toBe("skip-post: wrong repo");
    // Running it again is harmless (Buffer says the post is gone).
    const again = bufferMock({ deleteMsg: "Post not found" });
    await expect(skipPost(d, "daily-2026-12-14-0621", "again", again.client, NOW)).resolves.toMatch(/marked skipped/);
  });

  it("pre-marks a slot that isn't generated yet, and rejects ids that aren't slots", async () => {
    const d = db();
    expect(await skipPost(d, "weekly-2026-12-18", "holiday", null, NOW)).toMatch(/won't be generated/);
    expect((await getPost(d, "weekly-2026-12-18"))!.status).toBe("skipped");
    expect(await insertPost(d, { id: "weekly-2026-12-18", kind: "weekly", slotAt: NOW, status: "generated" }, NOW)).toBe(false);
    await expect(skipPost(d, "weekly-2026-12-17", "x", null, NOW)).rejects.toThrow(/not a post id/);
  });

  it("refuses to mark a Buffer post skipped without the key (it would still publish)", async () => {
    const d = db();
    await insertPost(d, { id: "daily-2026-12-14-0621", kind: "daily", slotAt: NOW, status: "generated" }, NOW);
    await updatePost(d, "daily-2026-12-14-0621", { status: "pushed", bufferIds: { ig1: "p1" } });
    await expect(skipPost(d, "daily-2026-12-14-0621", "x", null, NOW)).rejects.toThrow(/BUFFER_API_KEY/);
    expect((await getPost(d, "daily-2026-12-14-0621"))!.status).toBe("pushed");
  });
});

describe("slide images (social branch)", () => {
  it("builds raw.githubusercontent URLs and prunes posts older than 14 days", () => {
    expect(slideUrl("daily-2026-12-14-0621", 0, "moabbas7/gitrepos", "social")).toBe(
      "https://raw.githubusercontent.com/moabbas7/gitrepos/social/posts/daily-2026-12-14-0621/01.png",
    );
    expect(expiredPosts(["daily-2026-11-29-0621", "daily-2026-12-01-0621", "weekly-2026-12-11", "junk"], NOW)).toEqual(["daily-2026-11-29-0621"]);
  });

  it("writes numbered slides and drops expired folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "social-"));
    addPostImages("daily-2026-11-20-0621", [Buffer.from("a")], new Date("2026-11-20T00:00:00Z"), dir);
    const urls = addPostImages("daily-2026-12-14-0621", [Buffer.from("a"), Buffer.from("b")], NOW, dir);
    expect(urls).toHaveLength(2);
    expect(readdirSync(join(dir, "posts"))).toEqual(["daily-2026-12-14-0621"]);
    expect(readdirSync(join(dir, "posts", "daily-2026-12-14-0621"))).toEqual(["01.png", "02.png"]);
  });

  it("only pushes once every URL serves a PNG", async () => {
    const png = vi.fn(async () => new Response(null, { status: 200, headers: { "content-type": "image/png" } }));
    expect(await waitForUrls(["u1", "u2"], { fetchImpl: png as unknown as typeof fetch, delayMs: 0 })).toBeNull();
    const missing = vi.fn(async () => new Response(null, { status: 404, headers: { "content-type": "text/plain" } }));
    expect(await waitForUrls(["u1"], { fetchImpl: missing as unknown as typeof fetch, tries: 2, delayMs: 0 })).toMatch(/not reachable.*404/);
  });
});

describe("after the slot: did Buffer send it?", () => {
  const SLOT = "2026-12-16T06:21:00.000Z";
  async function pushed(readBack: Partial<MockPost>) {
    const d = db();
    await insertPost(d, { id: "daily-2026-12-16-0621", kind: "daily", slotAt: new Date(SLOT), status: "generated" }, NOW);
    await updatePost(d, "daily-2026-12-16-0621", { status: "pushed", bufferIds: { ig1: "p1" } });
    const m = bufferMock();
    m.posts.set("p1", { id: "p1", status: "scheduled", schedulingType: "automatic", dueAt: SLOT, assets: [], ...readBack });
    return { d, client: m.client, row: (await getPost(d, "daily-2026-12-16-0621"))! };
  }
  const at = (min: number) => new Date(Date.parse(SLOT) + min * 60_000);

  it("sent → published, with the Instagram link", async () => {
    const t = await pushed({ status: "sent", externalLink: "https://www.instagram.com/p/abc/" });
    expect(await settleOutcome(t.d, t.client, t.row, at(30))).toMatchObject({ action: "published (Buffer sent it)", problem: false });
    const r = (await getPost(t.d, t.row.id))!;
    expect(r.status).toBe("published");
    expect(r.meta.links).toEqual({ ig1: "https://www.instagram.com/p/abc/" });
  });

  it("Buffer error → missed, with Buffer's own message", async () => {
    const t = await pushed({ status: "error", error: { message: "Instagram could not fetch the media" } });
    expect(await settleOutcome(t.d, t.client, t.row, at(30))).toMatchObject({ action: "missed", problem: true });
    expect((await getPost(t.d, t.row.id))!).toMatchObject({ status: "missed", error: "Buffer reports a publishing error: Instagram could not fetch the media (Buffer post p1)" });
  });

  it("still scheduled: waits until 30 min after the slot, then missed (what happened on 14 Dec)", async () => {
    const t = await pushed({});
    expect(await settleOutcome(t.d, t.client, t.row, at(20))).toMatchObject({ action: "waiting for Buffer", problem: false });
    expect((await getPost(t.d, t.row.id))!.status).toBe("pushed");
    expect(await settleOutcome(t.d, t.client, t.row, at(31))).toMatchObject({ action: "missed", problem: true });
    expect((await getPost(t.d, t.row.id))!.error).toMatch(/Buffer had not sent it 31 min after its slot \(status=scheduled\)/);
  });

  it("can't be checked without the key: stays pushed and counts as a problem (red run)", async () => {
    const t = await pushed({});
    expect(await settleOutcome(t.d, null, t.row, at(31))).toMatchObject({ problem: true });
    expect((await getPost(t.d, t.row.id))!.status).toBe("pushed");
  });
});

describe("draft test", () => {
  const slides = (async () => new Response(new Uint8Array(PNG(1)), { status: 200, headers: { "content-type": "image/png" } })) as unknown as typeof fetch;

  it("uploads the newest post's slides as a draft, verifies it, deletes it, and stores nothing", async () => {
    const d = db();
    await insertPost(d, { id: "daily-2026-12-15-0621", kind: "daily", slotAt: new Date("2026-12-15T06:21:00Z"), status: "missed", slideUrls: ["u1"] }, NOW);
    await insertPost(d, { id: "daily-2026-12-16-0621", kind: "daily", slotAt: new Date("2026-12-16T06:21:00Z"), status: "missed", caption: "C", slideUrls: ["u1", "u2", "u3"] }, NOW);
    const { client, created, deleted, uploads } = bufferMock();
    const r = await draftTest(d, client, [{ id: "ig1", service: "instagram" }], { keep: false, fetchImpl: slides });
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).toMatch(/daily-2026-12-16-0621[\s\S]*draft p1 verified[\s\S]*Draft deleted again[\s\S]*PASS/);
    expect(uploads).toHaveLength(3);
    expect(created[0]).toMatchObject({ saveToDraft: true, schedulingType: "automatic" });
    expect(deleted).toEqual(["p1"]);
    expect((await getPost(d, "daily-2026-12-16-0621"))!).toMatchObject({ status: "missed", bufferIds: {} });
  });

  it("keeps the draft when asked, and fails clearly when Buffer would only notify", async () => {
    const d = db();
    await insertPost(d, { id: "daily-2026-12-16-0621", kind: "daily", slotAt: new Date("2026-12-16T06:21:00Z"), status: "missed", slideUrls: ["u1"] }, NOW);
    const kept = bufferMock();
    expect((await draftTest(d, kept.client, [{ id: "ig1", service: "instagram" }], { keep: true, fetchImpl: slides })).ok).toBe(true);
    expect(kept.deleted).toEqual([]);
    const notify = bufferMock({ readBack: { schedulingType: "notification" } });
    const r = await draftTest(d, notify.client, [{ id: "ig1", service: "instagram" }], { keep: false, fetchImpl: slides });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/FAIL.*not automatic publishing/);
    expect(notify.deleted).toEqual(["p1"]);
  });

  it("says so when there is nothing to test with", async () => {
    expect(await draftTest(db(), bufferMock().client, [{ id: "ig1", service: "instagram" }], { keep: false, fetchImpl: slides })).toEqual({ ok: false, lines: [expect.stringMatching(/No stored post/)] });
  });

  it("downloads slides and refuses anything that isn't a PNG", async () => {
    expect(await downloadSlides(["u1"], slides)).toEqual([PNG(1)]);
    const html = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    await expect(downloadSlides(["u1"], html)).rejects.toThrow(/not a PNG/);
  });
});

describe("post-now (one-off push of a failed/missed slot)", () => {
  const slides = (async () => new Response(new Uint8Array(PNG(1)), { status: 200, headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
  const ID = "daily-2026-12-16-0621";
  const T = new Date("2026-12-16T12:00:07Z");
  const DUE = "2026-12-16T12:11:00.000Z"; // now + 10 min, rounded up to the minute
  const ch = [{ id: "ig1", service: "instagram" }];
  const base = { runId: "actions-1", clock: () => T, recheck: async () => null, fetchImpl: slides, urlCheck: async () => null };

  async function slotRow(status: "failed" | "missed" | "pushed" | "published" | "generated", over: Partial<Parameters<typeof insertPost>[1]> = {}) {
    const d = db();
    await insertPost(d, { id: ID, kind: "daily", slotAt: new Date("2026-12-16T06:21:00Z"), status, caption: "C", repos: [{ id: 1, fullName: "o1/r1" }], slideUrls: ["u1", "u2", "u3"], error: "Buffer said no", meta: { title: "Hook", altTexts: ["a", "b", "c"] }, ...over }, NOW);
    return d;
  }

  it("schedules it 10 min out with the full read-back and records it as pushed at the new time", async () => {
    const d = await slotRow("failed");
    const { client, created, uploads, deleted } = bufferMock();
    const r = await postNow(d, client, ch, ID, base);
    expect(r.ok).toBe(true);
    expect(r.dueAt?.toISOString()).toBe(DUE);
    expect(uploads).toHaveLength(3);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ channelId: "ig1", mode: "customScheduled", schedulingType: "automatic", dueAt: DUE });
    expect(deleted).toEqual([]);
    const row = (await getPost(d, ID))!;
    expect(row).toMatchObject({ status: "pushed", slotAt: DUE, bufferIds: { ig1: "p1" }, error: null });
    expect(row.meta).toMatchObject({ title: "Hook", postNow: { dueAt: DUE, originalSlotAt: "2026-12-16T06:21:00.000Z", runId: "actions-1" } });
    expect(row.meta).not.toHaveProperty("postNowClaim");
    // The normal after-slot check then settles it from the new time.
    expect(await settleOutcome(d, client, row, new Date(Date.parse(DUE) + 31 * 60_000))).toMatchObject({ action: "missed" });
  });

  it("works for a missed slot too", async () => {
    const d = await slotRow("missed");
    expect((await postNow(d, bufferMock().client, ch, ID, base)).ok).toBe(true);
  });

  it("refuses future slots, other statuses, slots already in Buffer, and unknown ids, touching nothing", async () => {
    const cases: [() => Promise<ReturnType<typeof db>>, string, RegExp][] = [
      [() => slotRow("failed"), "daily-2026-12-21-0621", /no stored post/],
      [async () => slotRow("failed", { id: "daily-2026-12-21-0621", slotAt: new Date("2026-12-21T06:21:00Z") }), "daily-2026-12-21-0621", /in the future/],
      [() => slotRow("failed"), "daily-2026-12-17-0621", /not a post id/], // Thursday: no themed carousel
      [() => slotRow("pushed"), ID, /status is pushed/],
      [() => slotRow("published"), ID, /status is published/],
      [() => slotRow("generated"), ID, /status is generated/],
      [() => slotRow("failed"), "daily-2026-12-16-0622", /not a post id/],
      [async () => {
        const d = await slotRow("missed");
        await updatePost(d, ID, { bufferIds: { ig1: "old" } });
        return d;
      }, ID, /already has a Buffer post \(old\)/],
    ];
    for (const [make, id, why] of cases) {
      const d = await make();
      const before = await getPost(d, id);
      const m = bufferMock();
      const r = await postNow(d, m.client, ch, id, base);
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toMatch(why);
      expect(m.fetchImpl).not.toHaveBeenCalled();
      expect(await getPost(d, id)).toEqual(before);
    }
  });

  it("refuses while another post-now run holds the slot, but not a dead run's stale claim", async () => {
    const d = await slotRow("failed", { meta: { postNowClaim: { runId: "actions-0", at: "2026-12-16T11:50:00.000Z" } } });
    const m = bufferMock();
    const r = await postNow(d, m.client, ch, ID, base);
    expect(r.lines.join("\n")).toMatch(/post-now run \(actions-0.*already in progress/);
    expect(m.created).toEqual([]);
    const stale = await slotRow("failed", { meta: { postNowClaim: { runId: "actions-0", at: "2026-12-16T11:00:00.000Z" } } });
    expect((await postNow(stale, bufferMock().client, ch, ID, base)).ok).toBe(true);
  });

  it("a second run after the first succeeded refuses (it has a Buffer post now)", async () => {
    const d = await slotRow("failed");
    expect((await postNow(d, bufferMock().client, ch, ID, base)).ok).toBe(true);
    const again = bufferMock();
    expect((await postNow(d, again.client, ch, ID, base)).ok).toBe(false);
    expect(again.created).toEqual([]);
  });

  it("deletes the Buffer post and fails when the read-back is wrong; the slot keeps its status and can be retried", async () => {
    for (const readBack of [{ schedulingType: "notification" }, { dueAt: "2026-12-16T06:21:00.000Z" }, { assets: [{ id: "asset-1" }] }, { status: "draft" }]) {
      const d = await slotRow("missed");
      const m = bufferMock({ readBack });
      const r = await postNow(d, m.client, ch, ID, base);
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toMatch(/FAIL/);
      expect(m.deleted).toEqual(["p1"]);
      const row = (await getPost(d, ID))!;
      expect(row).toMatchObject({ status: "missed", slotAt: "2026-12-16T06:21:00.000Z", bufferIds: {}, error: "Buffer said no" });
      expect(row.meta).not.toHaveProperty("postNowClaim");
      expect(row.meta.postNowFailed).toMatchObject({ runId: "actions-1" });
      expect((await postNow(d, bufferMock().client, ch, ID, base)).ok).toBe(true);
    }
  });

  it("never pushes repos that turned hidden or spam, or slides that aren't served", async () => {
    const d = await slotRow("failed");
    const m = bufferMock();
    const r = await postNow(d, m.client, ch, ID, { ...base, recheck: async () => "o1/r1: blocklisted" });
    expect(r.lines.join("\n")).toMatch(/re-check failed.*blocklisted/);
    expect(m.created).toEqual([]);
    const r2 = await postNow(d, m.client, ch, ID, { ...base, urlCheck: async () => "slide u2 not reachable" });
    expect(r2.ok).toBe(false);
    expect(m.created).toEqual([]);
    expect((await getPost(d, ID))!.status).toBe("failed");
  });

  it("deletes the Buffer post again if a skip-post lands while it pushes", async () => {
    const d = await slotRow("failed");
    const m = bufferMock();
    const recheck = async () => {
      await updatePost(d, ID, { status: "skipped", error: "skip-post: no" });
      return null;
    };
    const r = await postNow(d, m.client, ch, ID, { ...base, recheck });
    expect(r.ok).toBe(false);
    expect(m.deleted).toEqual(["p1"]);
    expect((await getPost(d, ID))!).toMatchObject({ status: "skipped", bufferIds: {} });
  });
});

