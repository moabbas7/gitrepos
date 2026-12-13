/**
 * Real carousel renders (satori + resvg): sizes, slide counts, text fitting for long names and
 * summaries, non-Latin text without font downloads, avatar fallback. No network: avatars are null
 * or served by a stub fetch.
 */
import { describe, expect, it, vi } from "vitest";
import { SOCIAL } from "@/lib/social/config";
import { templateCopy } from "@/lib/social/copy";
import { measure } from "@/lib/social/fit";
import { avatarDataUri, loadAssets, renderCarousel } from "@/lib/social/render";
import { avatarRow, coverFits, repoFits, SLIDE_SIZE } from "@/lib/social/slides";
import type { SocialRepo } from "@/lib/social/types";

const NOW = new Date("2026-12-14T03:00:00Z");

function repo(id: number, over: Partial<SocialRepo> = {}): SocialRepo {
  return {
    id,
    owner: `owner${id}`,
    name: `tool${id}`,
    description: "Syncs your notes across devices, works offline and ships as a single binary",
    summary: null,
    summarySource: null,
    language: "Rust",
    topics: ["cli", "notes", "sync", "offline", "markdown"],
    stars: 12_345,
    gained: 2_100,
    spark: [10, 40, 80, 300, 900, 1500, 2100],
    avatarUrl: null,
    createdAt: "2026-12-01T00:00:00Z",
    ...over,
  };
}

const pngSize = (b: Buffer) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });

const input = (repos: SocialRepo[], kind: "daily" | "weekly") => ({
  kind,
  eyebrow: "TRENDING ON GITHUB · 14 DEC 2026",
  sub: "The repos gaining the most GitHub stars in the last 24 hours.",
  repos,
  copy: templateCopy(repos, kind, `${kind}-2026-12-14-0621`, NOW),
  handle: SOCIAL.handle,
  price: "£2.99",
  site: "https://gitrepos.dpdns.org",
});

describe("carousel rendering", () => {
  it(
    "renders 7 slides at 1080×1350 for a daily, with long names, non-Latin text and no avatars",
    async () => {
      const repos = [
        repo(1, { owner: "a-very-long-organisation-name-that-goes-on", name: "an-extremely-long-repository-name-with-many-parts-v2" }),
        repo(2, { description: "现代 Windows 任务管理器 · A modern task manager for Windows with process trees" }),
        repo(3, { description: "Ein schnelles Werkzeug für Übersetzungen — mit Unterstützung für Wörterbücher" }),
        repo(4, { spark: [] }),
        repo(5, { stars: 1_234_567, gained: 98_765 }),
      ];
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const assets = await loadAssets(repos);
      const pngs = await renderCarousel(input(repos, "daily"), assets);
      // No font or avatar downloads (resvg loads its bundled wasm from a data: URL).
      expect(fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => /^https?:/.test(u))).toEqual([]);
      fetchSpy.mockRestore();
      expect(pngs).toHaveLength(7);
      for (const p of pngs) {
        expect(pngSize(p)).toEqual({ w: SLIDE_SIZE.width, h: SLIDE_SIZE.height });
        expect(p.length).toBeLessThan(8 * 1024 * 1024); // Buffer's limit is 10 MB
      }
    },
    120_000,
  );

  it(
    "renders 12 slides for the weekly recap",
    async () => {
      const repos = Array.from({ length: 10 }, (_, i) => repo(i + 1, { spark: [0, 50, 120, 400, 800, 1100, 1600, 1900, 2300, 2500, 2800, 3000, 3100] }));
      const pngs = await renderCarousel(input(repos, "weekly"), await loadAssets(repos));
      expect(pngs).toHaveLength(12);
      for (const p of pngs) expect(pngSize(p)).toEqual({ w: 1080, h: 1350 });
    },
    180_000,
  );

  it("fits long names and summaries inside the slide (smaller size, then an ellipsis)", () => {
    const long = repo(1, { owner: "x".repeat(60), name: "y-".repeat(60) });
    const copy = { line: "word ".repeat(80).trim(), points: ["point ".repeat(30).trim(), "short"], paragraph: "" };
    const f = repoFits({ rank: 1, kind: "daily", repo: long, copy });
    expect(f.name.lines.length).toBeLessThanOrEqual(2);
    expect(f.name.clipped).toBe(true);
    expect(f.line.lines.length).toBeLessThanOrEqual(3);
    expect(f.line.lines.at(-1)!.endsWith("…")).toBe(true);
    for (const l of f.line.lines) expect(measure(l, "body", f.line.size)).toBeLessThanOrEqual(920 + 1);
    const c = coverFits({ eyebrow: "", headline: "10 open-source tools [[worth your weekend]]", sub: "s", repos: [] });
    expect(c.headline.clipped).toBe(false);
  });

  it("avatar row fits beside SWIPE for 5 and 10 repos", () => {
    for (const n of [5, 10]) expect(avatarRow(n).width).toBeLessThanOrEqual(720);
  });

  it("avatars: only avatars.githubusercontent.com, falls back to the monogram on any failure", async () => {
    const f = vi.fn(async () => new Response("nope", { status: 500 }));
    expect(await avatarDataUri("https://evil.example/a.png", f as unknown as typeof fetch)).toBeNull();
    expect(f).not.toHaveBeenCalled();
    expect(await avatarDataUri("https://avatars.githubusercontent.com/u/1?v=4", f as unknown as typeof fetch)).toBeNull();
    expect(String((f.mock.calls[0] as unknown[])[0])).toContain("s=248");
    const hang = vi.fn(async () => {
      throw new Error("timeout");
    });
    expect(await avatarDataUri("https://avatars.githubusercontent.com/u/1", hang as unknown as typeof fetch)).toBeNull();
  });
});
