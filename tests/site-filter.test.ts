/**
 * The site-wide content filter (AdSense: no adult, gambling, piracy, cheat or malware content) and
 * the spam review band, end to end: D1 rows -> siteContent (page selection + siteFilter) ->
 * snapshot -> every emitted surface.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentFilterHit, topicFilterHit } from "@/lib/content-filter";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { CONTENT_FILTER, SOCIAL, validateSocialConfig } from "@/lib/social/config";
import { ineligibleReason, type Candidate } from "@/lib/social/select";
import { filterHidden, hiddenHash } from "@/lib/site-data/hidden";
import { topicPages } from "@/lib/site-data/landing";
import { buildLatest } from "@/lib/site-data/latest";
import { buildSite, type Site } from "@/lib/site-data/load";
import { searchIndex } from "@/lib/site-data/search-index";
import { EMPTY_SNAPSHOT, type SiteSnapshot } from "@/lib/site-data/types";
import type { RepoCardData } from "@/lib/types";
import { siteContent, type SiteContent } from "../jobs/lib/site-content";
import { emitStatic, ogJobs, sitemapGroups } from "../scripts/emit-static";

const NOW = new Date("2026-12-13T12:00:00Z");
const hit = (r: Parameters<typeof contentFilterHit>[0]) => contentFilterHit(r, CONTENT_FILTER);

/** Both were in the 2026-12-22 daily carousel (text as on GitHub that day). */
const UNCENSORED = {
  owner: "kesnsandi",
  name: "Uncensored-AI-Image-Video-Generator",
  description: "Uncensored AI image & video generator for adults (18+). Design a realistic or anime character, then get photos and short videos of them right in the chat. No GPU, no setup.",
  topics: ["ai-chatbot", "ai-futa-generator", "nudity", "rule34", "unrestricted-ai"],
};
const OPPO = {
  owner: "GuangYiDing",
  name: "OPPO-Pad-Mini-macOS-Release",
  description: "Native macOS 27.3 on OPPO Pad Mini (OPD2515, 8.8-inch 2.5K 144Hz OLED) with iPadOS-grade touch UX, boot images & dual-boot guides",
  topics: [],
};

describe("content filter rules (config/social.json)", () => {
  it("the config validates, with exception phrases", () => {
    expect(validateSocialConfig(SOCIAL).errors).toEqual([]);
    expect(validateSocialConfig({ ...SOCIAL, contentFilterExceptions: ["Cheat Sheet"] }).errors.join()).toMatch(/contentFilterExceptions/);
    expect(validateSocialConfig({ ...SOCIAL, contentFilterExceptions: undefined }).errors.join()).toMatch(/contentFilterExceptions/);
  });

  it("catches the lures seen on the live site", () => {
    expect(hit({ owner: "endpoint527", name: "cs2-external-cheat", description: "CS2 Cheat — CS2 External Cheat" })).toBe("cheat");
    expect(hit({ owner: "x", name: "delta-executor", description: "Delta Executor PC & Delta Roblox Executor (2026)" })).toBe("executor");
    expect(hit({ owner: "x", name: "hwid-spoofer", description: "HWID Spoofer: Full-Featured Installer" })).toBe("spoofer");
    expect(hit({ owner: "x", name: "fisch-script", description: "Fisch Script (2026) — Keyless Roblox Fisch Script" })).toBe("keyless");
    expect(hit({ owner: "x", name: "adopt-me-script-hub", description: null })).toBe("script hub");
    expect(hit({ owner: "x", name: "tower-of-hell-roblox-script", description: null })).toBe("roblox script");
    expect(hit({ owner: "x", name: "y", description: "Telegram infostealer with panel" })).toBe("infostealer");
    expect(hit({ owner: "x", name: "windows-11-activator", description: null })).toBe("activator");
    expect(hit({ owner: "x", name: "ai-nsfw-art-generator", description: null })).toBe("nsfw");
    expect(hit({ owner: "x", name: "y", description: "online casino bot" })).toBe("casino");
    expect(hit({ owner: "x", name: "y", description: null, topics: ["wallhack"] })).toBe("wallhack");
  });

  it("leaves the known false positives alone (exception phrases, whole words)", () => {
    expect(hit({ owner: "OWASP", name: "CheatSheetSeries", description: "The OWASP Cheat Sheet Series was created to provide…" })).toBeNull();
    expect(hit({ owner: "a", name: "b", description: "Your Cheat Sheet for AI Engineering Interview" })).toBeNull();
    expect(hit({ owner: "labuladong", name: "fucking-algorithm", description: "Crack LeetCode, not only how, but also why." })).toBeNull();
    expect(hit({ owner: "google", name: "ax", description: "Agent Executor (AX) is Google's open agentic orchestration runtime" })).toBeNull();
    expect(hit({ owner: "sapdragon", name: "vac", description: "Valve Anti-Cheat (VAC) reconstructed in C++20" })).toBeNull();
    expect(hit({ owner: "yuaotian", name: "antigravity-proxy", description: "Transparent proxy injector for Antigravity" })).toBeNull();
    expect(hit({ owner: "x", name: "reshade-post-processing", description: "Windows post-processing injector for games" })).toBeNull();
    expect(hit({ owner: "vulnix0x4", name: "a-better-antivirus", description: "Free, open-source infostealer detection for Windows" })).toBeNull();
    expect(hit({ owner: "x", name: "y", description: "A training loop", topics: ["trainer", "exploit-db", "trojan"] })).toBeNull();
    // An exception only removes its own phrase: the rest of the text still counts.
    expect(hit({ owner: "x", name: "y", description: "Cheat sheet + CS2 cheat" })).toBe("cheat");
  });

  it("adult and uncensored generators (the 2026-12-22 carousel)", () => {
    expect(hit({ ...UNCENSORED, topics: [] })).toBe("uncensored");
    expect(hit({ owner: "x", name: "y", description: "Get pictures of your own character. For adults." })).toBe("for adults");
    expect(hit({ owner: "x", name: "ai-nudify", description: null })).toBe("nudify");
    expect(hit({ owner: "x", name: "y", description: null, topics: ["rule34"] })).toBe("rule34");
    // "18+" alone is usually a Node version, and "older adults" isn't adult content.
    expect(hit({ owner: "x", name: "y", description: "Needs Node 18+ and npm" })).toBeNull();
    expect(hit({ owner: "x", name: "y", description: "Photo checks for older adults and their families" })).toBeNull();
  });

  it("download-lure templates", () => {
    for (const description of [
      "Free open-source Windows PDF editor to merge, split, rotate, crop, reorder and organize PDF pages with a visual interface.",
      "Free offline Path of Exile build planner for skill trees, character stats, DPS calculations, items and theorycrafting on Windows.",
      "Fast, free Windows image viewer with photo browsing, editing, folder management, and optional video playback.",
      "Treesize Free for Windows 10/11. Scans your drives and folders to show exactly where disk space is being used.",
      "TFT Unlock Tool v6.2: native 64-bit Windows 10/11 portable x64 build with hot-reloadable JSON",
      "Trust Wallet Recovery [2026] — Standalone Windows 10/11 (x64) Release, Setup & Config",
      "DxO PhotoLab 10 desktop build alternative access tool with streamlined setup",
      "Keyshot Pro 2025, Keyshot Pro 2025 Windows, Keyshot Pro 2025, KeyShot Pro 2025",
    ]) expect(hit({ owner: "x", name: "y", description }), description).toMatch(/^lure template/);
    expect(hit({ owner: "x", name: "y", description: "Some DAW, free full version" })).toBe("free full version");
  });

  it("leaves real Windows apps alone", () => {
    for (const description of [
      "Free (libre) font editor for Windows, Mac OS X and GNU+Linux",
      "Free AI website builder for Windows, Mac and Linux. Release notes and downloads.",
      "Free, open-source AI Office suite: Docs, Sheets, Slides. Windows and macOS.",
      "Free and open-sourced terminal/ssh/sftp client(Linux, Mac, Windows, Android)",
      "Free Blender MCP server and add-on: 741 typed tools, on Windows, macOS and Linux",
      "A free, open-source Windows desktop organizer with native-feeling WinUI 3 widgets.",
      "Floating smart widget dock and taskbar replacement for Windows 10/11 (Tauri v2 + React)",
      "Fast, small, portable, no dependencies",
    ]) expect(hit({ owner: "x", name: "y", description }), description).toBeNull();
    // From a long-standing account with source and signed releases: allowed on purpose (2026-12-22).
    expect(hit(OPPO)).toBeNull();
  });

  it("filters topic slugs on their own", () => {
    for (const t of ["cheat", "aimbot", "mod-menu", "roblox-script", "nsfw"]) expect(topicFilterHit(t, CONTENT_FILTER)).not.toBeNull();
    for (const t of ["cheatsheet", "anti-cheat", "cheat-sheet", "ai", "cli"]) expect(topicFilterHit(t, CONTENT_FILTER)).toBeNull();
    const repos = [1, 2, 3].map(() => ({ topics: ["cheat", "cli"], gained7d: 1 }));
    expect(topicPages(repos, { exclude: (t) => topicFilterHit(t, CONTENT_FILTER) !== null }).map((t) => t.topic)).toEqual(["cli"]);
  });

  it("carousels use the same exceptions", () => {
    const c = {
      id: 1, owner: "OWASP", name: "CheatSheetSeries", description: "The OWASP Cheat Sheet Series", summary: "Concise security guidance for developers on many topics",
      summarySource: "ai", language: "Python", topics: [], stars: 1, gained: 1, spark: [], avatarUrl: null, createdAt: null,
      isArchived: false, isFork: false, isEmpty: false, hidden: false, spamScore: 0, spamFresh: true,
    } satisfies Candidate;
    expect(ineligibleReason(c, CONTENT_FILTER)).toBeNull();
    expect(ineligibleReason({ ...c, description: "CS2 cheat" }, CONTENT_FILTER)).toMatch(/content filter/);
    expect(ineligibleReason({ ...c, ...UNCENSORED }, CONTENT_FILTER)).toBe('content filter: "uncensored"');
    expect(ineligibleReason({ ...c, ...OPPO }, CONTENT_FILTER)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// End to end against SQLite
// ---------------------------------------------------------------------------

type Row = { id: number; owner: string; name: string; description?: string; topics?: string[]; spam_score?: number | null; is_spam?: number };
const REPOS: Row[] = [
  { id: 1, owner: "good", name: "fast-cli", description: "A fast CLI for everything", topics: ["cli"] },
  { id: 2, owner: "lure", name: "cs2-external-cheat", description: "CS2 Cheat ESP Aimbot", topics: ["cheat", "cli"] },
  { id: 3, owner: "review", name: "band-four", description: "Looks fine", topics: ["cli"], spam_score: 4 },
  { id: 4, owner: "review", name: "band-five-allowed", description: "Allowed by hand", topics: ["cli"], spam_score: 5 },
  { id: 5, owner: "OWASP", name: "CheatSheetSeries", description: "The OWASP Cheat Sheet Series", topics: ["cli"] },
  { id: 6, owner: "dyang886", name: "Game-Cheats-Manager", description: "Manage single-player game cheats", topics: ["cli", "cheat"] },
  { id: 7, owner: "fine", name: "score-three", description: "A small library", topics: ["cli"], spam_score: 3 },
  { id: 8, owner: "pinned", name: "nsfw-art", description: "AI NSFW art generator", topics: ["cli"] },
  { id: 9, owner: "spam", name: "is-spam", description: "Hidden by the spam guard", topics: ["cli"], is_spam: 1, spam_score: 8 },
  { id: 10, ...UNCENSORED },
  { id: 11, ...OPPO },
  { id: 12, owner: "quartzdev666", name: "windows-pdf-editor", description: "Free open-source Windows PDF editor to merge, split, rotate and crop PDF pages." },
];
const SHOWN = [1, 4, 5, 6, 7, 11];
const KEPT_OFF = REPOS.filter((r) => !SHOWN.includes(r.id));
const DIGEST_ONLY = { id: 99, owner: "gone", name: "casino-royale-bot", description: "Online casino bot" };

const card = (r: { id: number; owner: string; name: string; description?: string; topics?: string[] }, rank: number): RepoCardData => ({
  id: r.id, owner: r.owner, name: r.name, description: r.description ?? null, language: "TypeScript", topics: r.topics ?? [],
  stars: 100, forks: 1, avatarUrl: "", gained: 10 * (10 - rank), spark: [], rank,
});

async function seed() {
  const d = sqliteDb();
  applyMigrations(d);
  for (const r of REPOS) {
    await d.run(
      `INSERT INTO repos (id, owner, name, full_name, description, language, topics, stars, gained_7d, gained_30d, is_spam, spam_score, meta_refreshed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'TypeScript', ?, 100, 10, 10, ?, ?, ?, ?)`,
      [r.id, r.owner, r.name, `${r.owner}/${r.name}`.toLowerCase(), r.description ?? null, JSON.stringify(r.topics ?? []), r.is_spam ?? 0, r.spam_score ?? null, NOW.toISOString(), NOW.toISOString()],
    );
  }
  const allow = (full: string, id: number) =>
    d.run("INSERT INTO repo_blocklist (full_name, repo_id, action, reason, created_at) VALUES (?, ?, 'allow', 'test', ?)", [full, id, NOW.toISOString()]);
  await allow("review/band-five-allowed", 4);
  await allow("dyang886/game-cheats-manager", 6);
  await d.run("INSERT INTO page_pins (repo_id, reason, until, created_at) VALUES (8, 'promo', NULL, ?)", [NOW.toISOString()]);
  const items = REPOS.map((r, i) => card(r, i + 1));
  for (const [list, lang] of [["trending", "all"], ["trending", "typescript"]]) {
    await d.run("INSERT INTO rankings (list_type, period, language, payload, item_count, computed_at) VALUES (?, 'week', ?, ?, ?, ?)", [
      list, lang, JSON.stringify(items), items.length, NOW.toISOString(),
    ]);
  }
  await d.run("INSERT INTO digests (id, kind, period_key, title, intro, payload, published_at) VALUES ('weekly-2026-W49', 'weekly', '2026-W49', 'Week 49', NULL, ?, ?)", [
    JSON.stringify([card(DIGEST_ONLY, 1), ...items.map((c, i) => ({ ...c, rank: i + 2 }))]),
    NOW.toISOString(),
  ]);
  for (const t of ["cli", "cheat", "aimbot"]) await d.run("INSERT INTO topics (topic, repo_count, gained_7d, updated_at) VALUES (?, 5, 50, ?)", [t, NOW.toISOString()]);
  return d;
}

describe("site-wide filter, end to end", () => {
  const out = mkdtempSync(join(tmpdir(), "gr-site-filter-"));
  let content: SiteContent;
  let site: Site;
  let snap: SiteSnapshot;
  const files: string[] = [];
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  beforeAll(async () => {
    content = await siteContent(await seed(), NOW, { maxFiles: 18_000, maxPrebuilt: 5000 });
    const dailyExports = filterHidden(
      { rankings: [], digests: [], dailyExports: [{ date: "2026-12-12", rows: REPOS.map((r, i) => ({ period: "today", rank: i + 1, repoId: r.id, gained: 9 })) }] },
      content.hidden,
    ).dailyExports;
    const latestPosts = buildLatest(
      [{ id: "daily-2026-12-13-0621", kind: "daily", slotAt: "2026-12-13T06:21:00Z", status: "published", repos: REPOS.map((r) => ({ id: r.id, fullName: `${r.owner}/${r.name}` })), slideUrls: ["https://example.com/cover.png"], meta: {} }],
      { now: NOW, hidden: content.hidden, info: new Map(), onSite: () => true },
    );
    snap = {
      ...EMPTY_SNAPSHOT,
      generatedAt: NOW.toISOString(),
      trackingSince: "2026-10-01T00:00:00Z",
      rankings: content.rankings,
      repos: content.repos,
      topics: content.topics,
      digests: content.digests,
      dailyExports,
      hiddenHashes: [...content.hidden.names].map(hiddenHash).sort(),
      latestPosts,
    };
    site = buildSite(snap, NOW);
    await emitStatic(site, { og: false, out });
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(out);
  });

  const ids = (items: { id: number }[]) => items.map((i) => i.id).sort((a, b) => a - b);

  it("repo pages: only clean, exception and allowed repos are built (pins don't override the filter)", () => {
    expect(ids(content.repos)).toEqual(SHOWN);
    for (const r of KEPT_OFF) expect(site.repoByPath.has(`${r.owner}/${r.name}`.toLowerCase())).toBe(false);
    expect(content.pages.filtered.ids).toEqual(new Set([2, 8, 10, 12]));
    expect(content.contentFiltered).toBe(5); // 2, 8, 10, 12 + the digest-only repo
  });

  it("rankings and /lists: hidden repos removed, ranks renumbered", () => {
    for (const r of content.rankings) {
      expect(ids(r.items)).toEqual(SHOWN);
      expect(r.items.map((i) => i.rank)).toEqual(SHOWN.map((_, i) => i + 1));
    }
    const list = JSON.parse(readFileSync(join(out, "lists/trending-week-all.json"), "utf8")) as { items: RepoCardData[] };
    expect(ids(list.items)).toEqual(SHOWN);
  });

  it("digests: filtered even when the repo is no longer in D1", () => {
    expect(ids(content.digests[0].items)).toEqual(SHOWN);
    expect(site.digest("weekly", "2026-W49")!.items.some((i) => i.id === DIGEST_ONLY.id)).toBe(false);
  });

  it("topics: filtered slugs have no page and aren't listed", () => {
    expect(content.topics.map((t) => t.topic)).toEqual(["cli"]);
    expect(site.topics.map((t) => t.topic)).toEqual(["cli"]); // "cheat" is on allowed repo 6 only
    expect(sitemapGroups(site).topics.map((u) => u.path)).toEqual(["/topic/cli"]);
  });

  it("search: no hidden repo or filtered topic", () => {
    const index = JSON.parse(readFileSync(join(out, "search-index.json"), "utf8"));
    expect(index.r.map((r: string[]) => `${r[0]}/${r[1]}`).sort()).toEqual(SHOWN.map((id) => REPOS.find((r) => r.id === id)!).map((r) => `${r.owner}/${r.name}`).sort());
    expect(searchIndex(index, "cheat").map((h) => h.kind === "repo" && h.name)).not.toContain("cs2-external-cheat");
    expect(searchIndex(index, "cheat").some((h) => h.kind === "topic")).toBe(false);
  });

  it("sitemaps, badges, /data exports, OG images and /latest leave hidden repos out", () => {
    const all = files.map((f) => [f.slice(out.length), readFileSync(f, "utf8")] as const);
    for (const r of [...KEPT_OFF, DIGEST_ONLY]) {
      const needle = `${r.owner}/${r.name}`.toLowerCase();
      for (const [path, body] of all) {
        expect(path.toLowerCase(), path).not.toContain(r.name.toLowerCase());
        expect(body.toLowerCase(), path).not.toContain(needle);
        expect(body.toLowerCase(), path).not.toContain(`"${r.name.toLowerCase()}"`);
      }
    }
    expect(all.map(([p]) => p)).toEqual(expect.arrayContaining(["/sitemaps/repos.xml", "/data/latest.json", "/data/latest.csv", "/data/daily/2026-12-12.csv", "/badge/good/fast-cli.svg"]));
    expect(ogJobs(site).filter((j) => j.kind === "repo").map((j) => j.out).sort()).toEqual(
      content.repos.map((r) => `og/repo/${`${r.owner}__${r.name}`.toLowerCase()}.png`).sort(),
    );
    expect(ids(snap.latestPosts![0].repos)).toEqual(SHOWN);
  });

  it("/hidden.json: the 404 page won't link filtered or review-band repos on GitHub", () => {
    const { h } = JSON.parse(readFileSync(join(out, "hidden.json"), "utf8")) as { h: string[] };
    for (const r of [...KEPT_OFF, DIGEST_ONLY]) expect(h).toContain(hiddenHash(`${r.owner}/${r.name}`));
    for (const id of SHOWN) {
      const r = REPOS.find((x) => x.id === id)!;
      expect(h).not.toContain(hiddenHash(`${r.owner}/${r.name}`));
    }
  });
});
