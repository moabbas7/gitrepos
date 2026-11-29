import { describe, expect, it } from "vitest";
import { categorize, diffManifests, normalizePath, summarize, type Manifest } from "@/lib/build-report";

const f = (hash: string, bytes = 100) => ({ hash, bytes });

describe("build report", () => {
  it("categorises asset and prerender-cache paths", () => {
    expect(categorize("cdn-cgi/_next_cache/abc/route-cache/APP_PAGE/x/$/repo/o/n.cache")).toBe("repo pages");
    expect(categorize("cdn-cgi/_next_cache/abc/route-cache/APP_PAGE/x/$/index.cache")).toBe("other pages");
    expect(categorize("og/repo/o/n.png")).toBe("og: repo");
    expect(categorize("og/page/default.png")).toBe("og: pages");
    expect(categorize("_next/static/chunks/a.js")).toBe("_next (js/css)");
  });

  it("normalises the build id out of cache paths", () => {
    expect(normalizePath("cdn-cgi/_next_cache/BUILD1/route-cache/a.cache")).toBe(normalizePath("cdn-cgi/_next_cache/BUILD2/route-cache/a.cache"));
  });

  it("summarises files per repo", () => {
    const m: Manifest = {
      "cdn-cgi/_next_cache/b/route-cache/APP_PAGE/x/$/repo/o/a.cache": f("1", 1000),
      "cdn-cgi/_next_cache/b/route-cache/APP_PAGE/y/$/repo/o/b.cache": f("2", 3000),
      "og/repo/o/a.png": f("3", 50),
      "og/repo/o/b.png": f("4", 150),
      "badge/featured.svg": f("5"),
      "badge/o/a.svg": f("6"),
    };
    const s = summarize(m);
    expect(s.repos).toBe(2);
    expect(s.filesPerRepo).toBe(2.5);
    expect(s.repoPageBytes).toBe(2000);
    expect(s.repoOgBytes).toBe(100);
  });

  it("counts changed paths and the content that would upload", () => {
    const prev: Manifest = { "a.json": f("1"), "b.json": f("2"), "cdn-cgi/_next_cache/B1/x.cache": f("3"), "gone.txt": f("9") };
    const next: Manifest = { "a.json": f("1"), "b.json": f("2b", 40), "cdn-cgi/_next_cache/B2/x.cache": f("3"), "new.txt": f("2") };
    const d = diffManifests(prev, next);
    expect(d).toMatchObject({ addedPaths: 1, removedPaths: 1, changedPaths: 1, unchangedPaths: 2, uploadFiles: 1, uploadBytes: 40 });
  });
});
