/** /latest: carousels from social_posts, built into the snapshot and the static thumbnails. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { hiddenSet, NO_HIDDEN } from "@/lib/site-data/hidden";
import { buildLatest, latestWhen, type LatestSourcePost } from "@/lib/site-data/latest";
import { buildSite } from "@/lib/site-data/load";
import { EMPTY_SNAPSHOT } from "@/lib/site-data/types";
import { insertPost, postsBetween } from "@/lib/social/store";
import { LEAD_MS } from "../jobs/social";
import { emitStatic, STATIC_PATHS } from "../scripts/emit-static";

const NOW = new Date("2026-12-13T15:00:00Z");
const H = 3_600_000;

const post = (o: Partial<LatestSourcePost> & { id: string; slotAt: string }): LatestSourcePost => ({
  kind: "daily",
  status: "published",
  repos: [
    { id: 1, fullName: "acme/rocket" },
    { id: 2, fullName: "foo/bar" },
  ],
  slideUrls: [`https://raw.githubusercontent.com/x/y/social/posts/${o.id}/01.png`, "b", "c", "d"],
  meta: { title: "Two repos worth a look", altTexts: ["Cover: x", "#1 acme/rocket: Launches things fast.", "#2 foo/bar: Bars, but better."] },
  ...o,
});

const opts = (o: Partial<Parameters<typeof buildLatest>[1]> = {}) => ({
  now: NOW,
  hidden: NO_HIDDEN,
  info: new Map([[2, { summary: "Stored summary.", description: "desc" }]]),
  onSite: (owner: string) => owner === "acme",
  ...o,
});

describe("buildLatest", () => {
  it("lists generated, pushed and published posts of the last 14 days, newest first", () => {
    const out = buildLatest(
      [
        post({ id: "daily-2026-11-28-2027", slotAt: "2026-11-28T20:27:00Z" }), // > 14 days ago
        post({ id: "daily-2026-12-12-0621", slotAt: "2026-12-12T06:21:00Z" }),
        post({ id: "daily-2026-12-12-2027", slotAt: "2026-12-12T20:27:00Z", status: "skipped" }),
        post({ id: "daily-2026-12-13-0621", slotAt: "2026-12-13T06:21:00Z", status: "missed" }),
        post({ id: "daily-2026-12-13-2027", slotAt: "2026-12-13T20:27:00Z", status: "pushed" }),
        post({ id: "weekly-2026-12-11", slotAt: "2026-12-11T10:41:00Z", kind: "weekly" }),
      ],
      opts(),
    );
    expect(out.map((p) => p.id)).toEqual(["daily-2026-12-13-2027", "daily-2026-12-12-0621", "weekly-2026-12-11"]);
  });

  it("lists live launch posts with their source link, with or without repos", () => {
    const l = { id: "launch-2026-12-13-voyager", slotAt: "2026-12-13T13:00:00Z", title: "OpenAI just launched Voyager", sourceUrl: "https://openai.com/index/voyager", sourceLabel: "openai.com", coverUrl: "https://x/01.png", repos: [] };
    const out = buildLatest([post({ id: "daily-2026-12-13-0621", slotAt: "2026-12-13T06:21:00Z" })], opts({ launches: [l, { ...l, id: "old", slotAt: "2026-11-01T13:00:00Z" }, { ...l, id: "bad", sourceUrl: "javascript:x" }] }));
    expect(out.map((p) => p.id)).toEqual([l.id, "daily-2026-12-13-0621"]);
    expect(out[0]).toMatchObject({ kind: "launch", source: { url: l.sourceUrl, label: "openai.com" }, repos: [] });
    const withRepo = buildLatest([], opts({ launches: [{ ...l, repos: [{ id: 2, fullName: "foo/bar" }] }], hidden: hiddenSet([]) }));
    expect(withRepo[0].repos[0]).toMatchObject({ owner: "foo", name: "bar", line: "Stored summary." });
  });

  it("shows a post as soon as it is generated, hours before its slot", () => {
    const slot = new Date(NOW.getTime() + 3 * H).toISOString();
    const out = buildLatest([post({ id: "daily-2026-12-13-1800", slotAt: slot, status: "generated" })], opts());
    expect(out).toHaveLength(1);
  });

  it("takes title, slide one-liners, links and cover from the stored post", () => {
    const [p] = buildLatest([post({ id: "daily-2026-12-13-0621", slotAt: "2026-12-13T06:21:00Z" })], opts());
    expect(p.title).toBe("Two repos worth a look");
    expect(p.coverUrl).toMatch(/01\.png$/);
    expect(p.repos).toEqual([
      { id: 1, owner: "acme", name: "rocket", line: "Launches things fast.", onSite: true },
      { id: 2, owner: "foo", name: "bar", line: "Bars, but better.", onSite: false },
    ]);
  });

  it("falls back to the headline and the stored summary", () => {
    const [p] = buildLatest([post({ id: "d", slotAt: "2026-12-13T06:21:00Z", meta: { headline: "The [[fastest]] repos" } })], opts());
    expect(p.title).toBe("The fastest repos");
    expect(p.repos.map((r) => r.line)).toEqual([null, "Stored summary."]);
  });

  it("drops hidden repos, and posts left with none", () => {
    const hidden = hiddenSet([{ id: 1, full_name: null }]);
    const out = buildLatest(
      [post({ id: "a", slotAt: "2026-12-13T06:21:00Z" }), post({ id: "b", slotAt: "2026-12-12T06:21:00Z", repos: [{ id: 1, fullName: "acme/rocket" }] })],
      opts({ hidden }),
    );
    expect(out.map((p) => p.id)).toEqual(["a"]);
    expect(out[0].repos.map((r) => r.name)).toEqual(["bar"]);
  });

  it("formats the slot in UK time", () => {
    expect(latestWhen("2026-12-13T20:27:00Z")).toBe("Sun 13 Dec, 20:27");
    expect(latestWhen("2026-07-03T09:41:00Z")).toBe("Fri 3 Jul, 10:41"); // BST
  });

  it("reads posts the social job stores (D1 shape)", async () => {
    const db = sqliteDb(":memory:");
    applyMigrations(db);
    await insertPost(db, {
      id: "daily-2026-12-13-2027",
      kind: "daily",
      slotAt: new Date("2026-12-13T20:27:00Z"),
      status: "generated",
      repos: [{ id: 1, fullName: "acme/rocket" }],
      slideUrls: ["https://example.test/01.png"],
      meta: { title: "Hook", altTexts: ["Cover", "#1 acme/rocket: One line."] },
    });
    const rows = await postsBetween(db, new Date(NOW.getTime() - 14 * 86_400_000), new Date(NOW.getTime() + 2 * 86_400_000));
    const [p] = buildLatest(rows, opts());
    expect(p).toMatchObject({ id: "daily-2026-12-13-2027", title: "Hook", repos: [{ owner: "acme", name: "rocket", line: "One line." }] });
  });

  it("posts are generated early enough for an hourly build to publish them before the slot", () => {
    // Generated about 3 h ahead; hourly builds read D1 every hour and take well under an hour.
    expect(LEAD_MS).toBeGreaterThanOrEqual(150 * 60_000);
  });

  it("stays out of the sitemap (noindex)", () => {
    expect(STATIC_PATHS).not.toContain("/latest");
  });
});

describe("emit-static: /latest cover thumbnails", () => {
  it("writes a cached thumbnail per post and never fails the build on a bad cover", async () => {
    const out = mkdtempSync(join(tmpdir(), "gr-latest-"));
    const cacheDir = join(out, "cache");
    try {
      const [ok, bad] = buildLatest(
        [post({ id: "daily-2026-12-13-0621", slotAt: "2026-12-13T06:21:00Z" }), post({ id: "daily-2026-12-12-0621", slotAt: "2026-12-12T06:21:00Z" })],
        opts(),
      );
      const site = buildSite({ ...EMPTY_SNAPSHOT, latestPosts: [ok, bad] });
      let calls = 0;
      const fetchThumb = async (url: string) => {
        calls++;
        if (url.includes("2026-12-12")) throw new Error("HTTP 404");
        return Buffer.from("webp");
      };
      const s1 = await emitStatic(site, { og: false, thumbs: true, out, thumbOptions: { cacheDir, fetchThumb, log: () => {} } });
      expect(s1.latestThumbs).toEqual({ total: 2, cached: 0, fetched: 1, failed: 1 });
      expect(existsSync(join(out, "latest", "daily-2026-12-13-0621.webp"))).toBe(true);
      expect(existsSync(join(out, "latest", "daily-2026-12-12-0621.webp"))).toBe(false);

      const s2 = await emitStatic(site, { og: false, thumbs: true, out, thumbOptions: { cacheDir, fetchThumb, log: () => {} } });
      expect(s2.latestThumbs).toMatchObject({ cached: 1, fetched: 0 });
      expect(calls).toBe(3); // the good cover was fetched once

      await emitStatic(buildSite(EMPTY_SNAPSHOT), { og: false, thumbs: true, out, thumbOptions: { cacheDir, fetchThumb, log: () => {} } });
      expect(readdirSync(cacheDir)).toEqual([]);
      expect(existsSync(join(out, "latest"))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
