import { describe, expect, it } from "vitest";
import { ago, freshness } from "@/components/gr/live-dot";
import { compactHistory, expandHistory } from "@/lib/history";
import { slimEntry } from "../scripts/slim-cache";
import { ogStars, sitemapGroups } from "../scripts/emit-static";
import { buildSite } from "@/lib/site-data/load";
import { EMPTY_SNAPSHOT, type SnapshotRepo } from "@/lib/site-data/types";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

describe("honest 'updated X ago' (LiveDot)", () => {
  it("fresh under 2 h: gradient dot + 'updated X min ago'", () => {
    expect(freshness(minsAgo(14), NOW)).toEqual({ state: "fresh", text: "updated 14 min ago", iso: minsAgo(14) });
    expect(freshness(minsAgo(0), NOW)).toMatchObject({ text: "updated just now" });
  });
  it("delayed from 2 h: 'last updated X h ago'", () => {
    expect(freshness(minsAgo(130), NOW)).toMatchObject({ state: "delayed", text: "last updated 2 h ago" });
  });
  it("stale after 6 h: says updates are delayed", () => {
    expect(freshness(minsAgo(7 * 60), NOW)).toMatchObject({ state: "stale", text: "last updated 7 h ago — updates are delayed" });
    expect(ago(minsAgo(3 * 24 * 60), NOW)).toBe("3 d ago");
  });
  it("unknown without data", () => {
    expect(freshness(null, NOW)).toEqual({ state: "unknown" });
    expect(freshness("garbage", NOW)).toEqual({ state: "unknown" });
  });
});

describe("compact star history", () => {
  it("round-trips, including gaps", () => {
    const pts = [
      { date: "2026-10-30", stars: 10 },
      { date: "2026-10-31", stars: 12 },
      { date: "2026-11-03", stars: 20 },
    ];
    const c = compactHistory(pts);
    expect(c).toEqual({ start: "2026-10-30", points: [[0, 10], [1, 12], [4, 20]] });
    expect(expandHistory(c)).toEqual(pts);
  });

  it("is under a third of the object form for 90 days", () => {
    const pts = Array.from({ length: 90 }, (_, i) => ({ date: new Date(Date.UTC(2026, 8, 1) + i * 86_400_000).toISOString().slice(0, 10), stars: 12_000 + i * 37 }));
    expect(JSON.stringify(compactHistory(pts)).length).toBeLessThan(JSON.stringify(pts).length / 3);
  });
});

describe("slim-cache", () => {
  const entry = JSON.stringify({ type: "app", meta: { status: 200 }, html: "<html/>", rsc: "0:{}", segmentData: { "/_full": "0:{}" } });
  it("drops prefetch segments from repo pages only", () => {
    const out = slimEntry(".open-next/cache/b/route-cache/APP_PAGE/x/$/repo/o/n.cache", entry);
    expect(JSON.parse(out!)).toEqual({ type: "app", meta: { status: 200 }, html: "<html/>", rsc: "0:{}" });
    expect(slimEntry(".open-next/cache/b/route-cache/APP_PAGE/x/$/index.cache", entry)).toBeNull();
    expect(slimEntry(".open-next/cache/b/route-cache/APP_PAGE/x/$/topic/ai.cache", entry)).toBeNull();
  });
  it("leaves entries that couldn't serve a navigation untouched", () => {
    const noRsc = JSON.stringify({ type: "app", html: "<html/>", segmentData: {} });
    expect(slimEntry("x/$/repo/o/n.cache", noRsc)).toBeNull();
  });
});

describe("stable OG and sitemap inputs", () => {
  it("rounds star counts so OG images change only when the number visibly does", () => {
    expect([7, 99, 100, 523, 529, 999, 1234, 8089].map(ogStars)).toEqual(["7", "99", "100+", "520+", "520+", "990+", "1.2k", "8.1k"]);
  });
  it("sitemap lastmod is a date and a repo's own last change, not the build hour", () => {
    const repo = { id: 1, owner: "o", name: "n", pushedAt: "2026-11-20T08:00:00Z", reason: "ranked", topics: [] } as unknown as SnapshotRepo;
    const site = buildSite({
      ...EMPTY_SNAPSHOT,
      generatedAt: "2026-11-29T12:17:00Z",
      repos: [repo],
      history: { "1": [["2026-11-27", 5, 100]] },
    });
    const g = sitemapGroups(site);
    expect(g.pages[0].lastmod).toBe("2026-11-29");
    expect(g.repos[0].lastmod).toBe("2026-11-27");
  });
});
