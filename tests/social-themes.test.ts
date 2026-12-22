/** Daily themes: rotation, matching, guardrails, hooks, the hacking disclaimer and theme selection. */
import { describe, expect, it, vi } from "vitest";
import themesJson from "@/config/themes.json";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { validateCaption, validateSlideCopy, allowedTags } from "@/lib/social/caption";
import { SOCIAL } from "@/lib/social/config";
import { generateCopy, templateCopy } from "@/lib/social/copy";
import { coverFits } from "@/lib/social/slides";
import { insertPost, lastTheme, updatePost } from "@/lib/social/store";
import { parseThemes, themeBlockReason, themeById, themeFit, themeHook, themeHookErrors, themeOrder, THEMES, TRENDING, type ThemeRepo } from "@/lib/social/themes";
import type { SocialRepo } from "@/lib/social/types";
import { buildPost, pickTheme, recheckReason } from "../jobs/social";
import type { GitHub } from "../jobs/lib/github";
import { gainingRows, themeCandidates } from "../jobs/lib/social-data";

const NOW = new Date("2026-12-22T03:30:00Z");
const theme = (id: string) => themeById(id)!;
const r = (over: Partial<ThemeRepo>): ThemeRepo => ({ owner: "acme", name: "thing", description: "", topics: [], stars: 5000, createdAt: "2024-01-01T00:00:00Z", ...over });
const DISCLAIMER = "For educational purposes only. Only test systems you own or have permission to test.";

describe("rotation", () => {
  it("has the 15 themes, trending first", () => {
    expect(THEMES).toHaveLength(15);
    expect(THEMES[0].id).toBe(TRENDING);
  });

  it("goes through every theme once before repeating, never the same one two days running", () => {
    const used: string[] = [];
    let last: string | null = "trending";
    for (let d = 0; d < 30; d++) {
      const next: string = themeOrder(last)[0].id;
      expect(next).not.toBe(last);
      used.push((last = next));
    }
    expect(new Set(used.slice(0, 15)).size).toBe(15);
    for (const t of THEMES) expect(themeOrder(t.id).map((x) => x.id)).not.toContain(t.id);
    expect(themeOrder(null)[0].id).toBe(TRENDING);
  });

  it("continues from the last daily's stored theme; old dailies count as trending, recaps and failures don't count", async () => {
    const d = sqliteDb();
    applyMigrations(d);
    const add = (id: string, iso: string, kind: "daily" | "weekly", status: "generated" | "failed", meta = {}) => insertPost(d, { id, kind, slotAt: new Date(iso), status, meta }, NOW);
    const at = new Date("2026-12-25T06:21:00Z");
    expect(await lastTheme(d, at)).toBeNull();
    await add("daily-2026-12-21-0621", "2026-12-21T06:21:00Z", "daily", "generated");
    expect(await lastTheme(d, at)).toBe("trending");
    await add("daily-2026-12-22-0621", "2026-12-22T06:21:00Z", "daily", "generated", { theme: "games" });
    await add("weekly-2026-12-23", "2026-12-23T10:41:00Z", "weekly", "generated");
    await add("daily-2026-12-24-0621", "2026-12-24T06:21:00Z", "daily", "failed");
    expect(await lastTheme(d, at)).toBe("games");
    // The post itself (regenerated) never counts as its own predecessor.
    expect(await lastTheme(d, new Date("2026-12-22T06:21:00Z"))).toBe("trending");
    // A themed post that was generated and then missed still counts.
    await updatePost(d, "daily-2026-12-22-0621", { status: "missed" });
    expect(await lastTheme(d, at)).toBe("games");
  });
});

describe("matching", () => {
  it("matches a topic, or a phrase in the repo's own name or description, not the AI summary", () => {
    const t = theme("games");
    expect(themeFit(t, r({ description: "A 2D game engine" }), NOW)).toBe(2);
    expect(themeFit(t, r({ topics: ["Godot"] }), NOW)).toBe(1);
    expect(themeFit(t, r({ description: "Notes app", summary: "Could be used with any game engine" }), NOW)).toBe(0);
  });

  it("needs established repos: 1,000 stars and 90 days", () => {
    const t = theme("games");
    expect(themeFit(t, r({ topics: ["godot"], stars: 999 }), NOW)).toBe(0);
    expect(themeFit(t, r({ topics: ["godot"], createdAt: "2026-11-25T00:00:00Z" }), NOW)).toBe(0);
    expect(themeFit(t, r({ topics: ["godot"], createdAt: null }), NOW)).toBe(0);
  });

  it("hidden gems are smaller repos", () => {
    const t = theme("hidden-gems");
    expect(themeFit(t, r({ stars: 4000 }), NOW)).toBe(2);
    expect(themeFit(t, r({ stars: 10_000 }), NOW)).toBe(0);
    expect(themeFit(t, r({ stars: 200 }), NOW)).toBe(0);
  });
});

describe("guardrails", () => {
  const blocked = (id: string, over: Partial<ThemeRepo>) => themeBlockReason(theme(id), r(over));

  it("make money: no crypto, trading, gambling, MLM or spam tools", () => {
    for (const description of ["Crypto wallet for online stores", "Automated trading for your side hustle", "Casino e-commerce kit", "MLM marketing platform", "Bulk WhatsApp marketing sender", "Email scraper for marketing leads"])
      expect(blocked("side-hustle", { description }), description).toMatch(/guardrail/);
    expect(blocked("side-hustle", { description: "Open-source invoicing for freelancers" })).toBeNull();
  });

  it("games: no cheats, online-game hacks or piracy", () => {
    for (const description of ["Aimbot for a shooter", "Game cheats collection", "Roblox game engine executor", "Nintendo emulator", "Game repack downloader", "Speed modifier for any game engine"])
      expect(blocked("games", { description }), description).toMatch(/guardrail/);
    expect(blocked("games", { description: "Cross-platform 2D and 3D game engine" })).toBeNull();
  });

  it("hacking: only the hand-checked list, whatever a repo says about itself", () => {
    expect(blocked("hacking", { owner: "NationalSecurityAgency", name: "ghidra", description: "Reverse engineering framework" })).toBeNull();
    expect(blocked("hacking", { owner: "someone", name: "pentest-tool", description: "Ethical hacking toolkit", topics: ["pentesting"] })).toMatch(/not on the hacking list/);
    expect(theme("hacking").only!.size).toBeGreaterThan(30);
  });

  it("hacking: the excluded kinds are blocked even for a listed name", () => {
    for (const description of ["A remote access trojan", "Info stealer builder", "Keylogger", "Phishing kit", "DDoS tool", "Instagram hack", "WhatsApp hacker", "Carding toolkit", "Spyware for phones", "Account cracker"])
      expect(blocked("hacking", { owner: "nmap", name: "nmap", description }), description).toMatch(/guardrail/);
  });
});

describe("hooks", () => {
  it("every configured hook passes the rules, and each theme varies them", () => {
    for (const t of THEMES.slice(1)) {
      expect(t.hooks.length).toBeGreaterThanOrEqual(3);
      for (const h of t.hooks) expect(themeHookErrors(t, h, 5), h).toEqual([]);
    }
    const g = theme("games");
    // Next time the theme comes round (15 days later) it has another hook.
    expect(themeHook(g, "daily-2026-12-22-0621")).not.toBe(themeHook(g, "daily-2027-01-06-0621"));
  });

  it("allows the money hook in the money theme only, and never an amount", () => {
    const hook = "[[Make money while you sleep]] with these 5 repos";
    expect(themeHookErrors(theme("side-hustle"), hook, 5)).toEqual([]);
    expect(themeHookErrors(theme("games"), hook, 5).join()).toMatch(/money/);
    expect(themeHookErrors(theme("side-hustle"), "Earn $5,000 a month with these 5 repos", 5).join()).toMatch(/amount/);
    expect(themeHookErrors(theme("side-hustle"), "Make 10k with these 5 repos", 5).join()).toMatch(/amount/);
    expect(themeHookErrors(theme("free-alternatives"), "Free alternatives to paid apps", 5)).toEqual([]);
  });

  it("never promises hacking other people's accounts or devices, says star, or gets the count wrong", () => {
    const t = theme("hacking");
    for (const h of ["Hack any Instagram account with these 5", "5 tools to spy on someone", "Crack WiFi passwords with 5 repos", "5 repos that unlock any phone"]) expect(themeHookErrors(t, h, 5).join(), h).toMatch(/hacking accounts/);
    expect(themeHookErrors(t, "5 hacking tools security pros actually use", 5)).toEqual([]);
    expect(themeHookErrors(t, "5 most starred hacking tools", 5).join()).toMatch(/star/);
    expect(themeHookErrors(t, "7 hacking tools security pros use", 5).join()).toMatch(/says 7/);
  });

  it("a broken config fails loudly", () => {
    const bad = structuredClone(themesJson) as { themes: { hooks?: string[] }[] };
    bad.themes[1].hooks = ["5 most [[starred]] plugins today", "ok hook [[right here]] now"];
    expect(() => parseThemes(bad)).toThrow(/star/);
  });
});

const repo = (id: number, over: Partial<SocialRepo> = {}): SocialRepo => ({
  id, owner: `owner${id}`, name: `tool${id}`, description: "Checks web apps for known security problems and explains each one", summary: null, summarySource: null, language: "Go", topics: ["security"],
  stars: 9000, gained: 40, spark: [1, 2, 3, 4, 5, 6, 7], avatarUrl: null, createdAt: "2020-01-01T00:00:00Z", ...over,
});
const five = [1, 2, 3, 4, 5].map((i) => repo(i));
const slot = { id: "daily-2026-12-23-0621", kind: "daily" as const, at: new Date("2026-12-23T06:21:00Z"), ukDay: "2026-12-23" };

describe("hacking disclaimer", () => {
  it("is on the cover and in the caption, in full", async () => {
    const t = theme("hacking");
    expect(t.disclaimer).toBe(DISCLAIMER);
    const g = await buildPost(slot, five, NOW, false, t);
    expect(g.caption).toContain(`\n\n${DISCLAIMER}\n\n${SOCIAL.cta}\n${SOCIAL.promo}\n\n#`);
    expect(g.altTexts[0]).toContain(DISCLAIMER);
    const fit = coverFits({ eyebrow: "", headline: g.copy.headline, sub: "x", repos: five, disclaimer: DISCLAIMER }).disclaimer!;
    expect(fit.clipped).toBe(false);
    expect(fit.lines.join(" ")).toBe(DISCLAIMER);
    const check = (text: string) => validateCaption(text, { cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: allowedTags(SOCIAL.hashtags), repoNames: five.map((x) => x.name), theme: t });
    expect(check(g.caption)).toEqual([]);
    expect(check(g.caption.replace(`${DISCLAIMER}\n\n`, "")).join()).toMatch(/disclaimer/);
  }, 30_000);

  it("other themes and trending have none", async () => {
    expect(THEMES.filter((t) => t.disclaimer).map((t) => t.id)).toEqual(["hacking"]);
    const g = await buildPost(slot, five, NOW, false, theme(TRENDING));
    expect(g.caption).not.toContain("educational");
    // Trending keeps the original headline rules (number first).
    expect(g.copy.headline).toMatch(/^5 /);
  }, 30_000);
});

describe("theme copy from Gemini", () => {
  const answer = (over: object) => ({
    apiKey: "k",
    fetchImpl: vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
      hook: "Security tools the pros rely on", headline: "The security tools [[pros rely on]]",
      repos: five.map((x) => ({ line: "Finds known problems in web apps.", points: ["Runs in the terminal", "Explains each finding"], paragraph: `${x.name} finds known problems in web apps.` })), ...over,
    }) }] } }] }), { status: 200 })) as unknown as typeof fetch,
  });
  const run = (over: object, id = "hacking") => generateCopy(five, "daily", { seed: slot.id, now: NOW, moneyWords: [], gemini: answer(over), theme: theme(id) });

  it("accepts a good hook that doesn't start with the number", async () => {
    expect(await run({})).toMatchObject({ source: "ai", headline: "The security tools [[pros rely on]]" });
  });

  it("falls back to the theme's own hook when a rule is broken", async () => {
    for (const over of [{ headline: "Hack [[any Instagram account]] today" }, { hook: "How to spy on your friends" }, { headline: "The most [[starred]] security tools" }, { headline: "Make [[easy money]] with security" }]) {
      const c = await run(over);
      expect(c.source).toBe("template");
      expect(theme("hacking").hooks).toContain(c.headline);
    }
  });

  it("template copy is valid for every theme", () => {
    for (const t of THEMES.slice(1)) expect(validateSlideCopy(templateCopy(five, "daily", slot.id, NOW, undefined, t), 5, { kind: "daily", theme: t }), t.id).toEqual([]);
  });
});

describe("picking the day's theme", () => {
  async function setup(rows: { id: number; owner?: string; name?: string; description?: string; topics?: string[]; stars?: number }[]) {
    const d = sqliteDb();
    applyMigrations(d);
    for (const x of rows)
      await d.run(
        `INSERT INTO repos (id, owner, name, full_name, description, topics, stars, created_at, gained_24h, gained_7d, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2020-01-01T00:00:00Z', 20, ?, '2026-12-22')`,
        [x.id, x.owner ?? `o${x.id}`, x.name ?? `n${x.id}`, `${x.owner ?? `o${x.id}`}/${x.name ?? `n${x.id}`}`, x.description ?? "A cross-platform game engine for everyone", JSON.stringify(x.topics ?? []), x.stars ?? 5000, 1000 - x.id],
      );
    return { d };
  }

  const fakeGh = { spamSignals: async () => new Map(), spamErrors: [] } as unknown as GitHub;
  const gamesFor = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));

  it("passes over a theme that can't fill 5, without repeating a recent repo or relaxing safety", async () => {
    const { d } = await setup(gamesFor(6));
    await d.run("INSERT INTO repo_blocklist (full_name, action, reason, created_at) SELECT full_name, 'allow', 't', ? FROM repos", [NOW.toISOString()]);
    const rows = await gainingRows(d);
    expect(rows).toHaveLength(6);
    const passedOver: { theme: string; safe: number }[] = [];
    // After "mac-iphone" comes "games".
    const o = { last: "mac-iphone", n: 5, now: NOW, passedOver };
    const ok = await pickTheme(d, { hist: {}, cache: {} }, fakeGh, rows, { ...o, exclude: new Set([1]) });
    expect(ok.theme?.id).toBe("games");
    expect(ok.sel.picked.map((x) => x.id)).toEqual([2, 3, 4, 5, 6]);
    // One more recent repo: games has 4 left and is passed over; nothing else fits, so no post.
    const none = await pickTheme(d, { hist: {}, cache: {} }, fakeGh, rows, { ...o, exclude: new Set([1, 2]) });
    expect(none.theme).not.toBe("games");
    expect(passedOver).toContainEqual({ theme: "games", safe: 4 });
  });

  it("takes one repo per owner, the biggest first", async () => {
    const { d } = await setup([{ id: 1, owner: "same" }, { id: 2, owner: "Same", name: "two" }, { id: 3 }]);
    const s = await themeCandidates(await gainingRows(d), theme("games"), {}, {}, null, NOW, { pool: 10, exclude: new Set() });
    expect(s.candidates.map((c) => c.id)).toEqual([1, 3]);
  });

  it("the re-check before pushing applies the theme's guardrails again", async () => {
    const { d } = await setup([{ id: 1, description: "A game engine with aimbot support" }]);
    await d.run("INSERT INTO repo_blocklist (full_name, action, reason, created_at) SELECT full_name, 'allow', 't', ? FROM repos", [NOW.toISOString()]);
    const repos = [{ id: 1, fullName: "o1/n1" }];
    expect(await recheckReason(d, { hist: {}, cache: {} }, fakeGh, repos, NOW, theme("games"))).toMatch(/guardrail|content filter/);
    const { d: ok } = await setup([{ id: 1, description: "A game engine with modding built in" }]);
    await ok.run("INSERT INTO repo_blocklist (full_name, action, reason, created_at) SELECT full_name, 'allow', 't', ? FROM repos", [NOW.toISOString()]);
    expect(await recheckReason(ok, { hist: {}, cache: {} }, fakeGh, repos, NOW)).toBeNull();
    expect(await recheckReason(ok, { hist: {}, cache: {} }, fakeGh, repos, NOW, theme("games"))).toMatch(/games guardrail: "modding"/);
  });
});
