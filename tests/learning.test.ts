/** The learner: metrics, scoring, weights, picks, texts, and a whole run on the real schema. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { planDaily, planHook, planOrder, roll, EXPLOIT_SHARE, type Weight } from "@/lib/learning/apply";
import { buildBrief, ideaThemes } from "@/lib/learning/brief";
import { parseLearningConfig } from "@/lib/learning/config";
import { captionTopic } from "@/lib/learning/features";
import { HOOK_STYLES, hookStyle, styledHook } from "@/lib/learning/hooks";
import { insight, insightRows } from "@/lib/learning/insights";
import { MAX_WEIGHT, MIN_WEIGHT, nextWeights, units, weightChanges, type Unit, type WeightRow } from "@/lib/learning/learn";
import { fetchMetrics, parseMetrics } from "@/lib/learning/metrics";
import { reportLines, runLearning, type LearnDeps } from "@/lib/learning/run";
import { compareMetric, median, reached, scoreAll, scorePost } from "@/lib/learning/score";
import type { LearnPost, Metrics, Platform, PostType } from "@/lib/learning/types";
import { latestVisits, visitsAround } from "@/lib/learning/visits";
import { templateCopy } from "@/lib/social/copy";
import { themeById, themeHookErrors, themeOrder, THEMES, TRENDING } from "@/lib/social/themes";
import { reelIdeas } from "../jobs/lib/reel-ideas";
import { signals } from "./spam-signals";

const NOW = new Date("2027-03-01T02:00:00Z");
const DAY = 86_400_000;
const ago = (days: number, from = NOW) => new Date(from.getTime() - days * DAY).toISOString();
const ON = { learning: "on" } as const;
const OFF = { learning: "off" } as const;

let seq = 0;
function post(o: { days?: number; platform?: Platform; type?: PostType; metrics?: Metrics | null; theme?: string | null; hook?: string | null; id?: string; score?: number | null; folder?: string; title?: string } = {}): LearnPost {
  const id = o.id ?? `p${++seq}`;
  return {
    bufferId: `${id}:${o.platform ?? "instagram"}`,
    postId: id,
    platform: o.platform ?? "instagram",
    type: o.type ?? "carousel",
    sentAt: ago(o.days ?? 10),
    features: { theme: o.theme ?? null, hookStyle: o.hook ?? null, title: o.title ?? null, repos: [], topics: [], languages: [], time: "06:21", captionLength: 100, slides: 7, folder: o.folder, dateUk: o.folder ? ago(o.days ?? 10).slice(0, 10) : undefined },
    metrics: o.metrics === undefined ? { views: 1000, saves: 20, shares: 10, comments: 10, follows: 5 } : o.metrics,
    metricsUpdatedAt: NOW.toISOString(),
    score: o.score ?? null,
  };
}
const typical = (n: number, over: Parameters<typeof post>[0] = {}) => Array.from({ length: n }, (_, i) => post({ days: 12 + i, ...over }));

describe("metrics from Buffer", () => {
  it("reads the types we use; an impossible 0 is 'not reported', a real 0 stays", () => {
    const raw = [["views", 500], ["reach", 0], ["reactions", 12], ["saves", 0], ["averageTimeWatched", 0], ["somethingNew", 3]].map(([type, value]) => ({ type, value }));
    expect(parseMetrics(raw)).toEqual({ views: 500, likes: 12, saves: 0 });
    expect(parseMetrics(null)).toBeNull();
    expect(parseMetrics([])).toBeNull();
    expect(parseMetrics("changed")).toBeNull();
    expect(parseMetrics([{ type: "views", value: "12" }, { type: "toString", value: 3 }])).toBeNull();
  });

  it("pages through every platform, and one that fails doesn't stop the others", async () => {
    const seen: { filter: { channelIds: string[]; dueAt: { start: string } } }[] = [];
    const client = {
      channels: async () => ["ig", "tt", "yt"].map((id) => ({ id, organizationId: "org" })) as never,
      gql: async <T,>(_q: string, v?: Record<string, unknown>) => {
        const input = v!.input as (typeof seen)[number];
        seen.push(input);
        if (input.filter.channelIds[0] === "tt") throw new Error('Cannot query field "metrics" on type "Post"');
        const second = v!.after === "c1";
        return { posts: { edges: [{ node: { id: `${input.filter.channelIds[0]}${second ? 2 : 1}`, text: "t", sentAt: ago(3), metrics: [{ type: "views", value: 5 }], metricsUpdatedAt: ago(0) } }], pageInfo: { hasNextPage: !second, endCursor: second ? null : "c1" } } } as T;
      },
    };
    const r = await fetchMetrics(client, { instagram: "ig", tiktok: "tt", youtube: "yt" }, NOW);
    expect([...r.posts.keys()]).toEqual(["ig1", "ig2", "yt1", "yt2"]);
    expect(r.problems).toEqual([expect.stringMatching(/^tiktok metrics unavailable: Cannot query field/)]);
    expect(seen[0].filter.dueAt.start).toBe(ago(30));
    expect(seen.at(-1)!.filter.dueAt.start).toBe(ago(90));
  });
});

describe("score", () => {
  it("100 is typical; more saves, comments and follows score higher", () => {
    const peers = typical(6);
    expect(scorePost(post({ days: 10 }), peers)).toBeGreaterThan(95);
    expect(scorePost(post({ days: 10 }), peers)).toBeLessThan(105);
    const good = scorePost(post({ metrics: { views: 1000, saves: 60, shares: 30, comments: 10, follows: 5 } }), peers)!;
    const bad = scorePost(post({ metrics: { views: 300, saves: 2, shares: 1, comments: 1, follows: 0 } }), peers)!;
    expect(good).toBeGreaterThan(130);
    expect(bad).toBeLessThan(50);
  });

  it("one viral number is capped", () => {
    const s = scorePost(post({ metrics: { views: 5_000_000, saves: 90_000, shares: 90_000, comments: 90_000, follows: 90_000 } }), typical(6))!;
    expect(s).toBe(400);
  });

  it("adjusts for age: early numbers aren't judged against finished ones", () => {
    const early = post({ days: 1, metrics: { views: 600, saves: 12, shares: 6, comments: 6, follows: 3 } });
    expect(reached("instagram", 1)).toBe(0.6);
    expect(scorePost(early, typical(6))).toBeGreaterThan(90);
    for (const p of ["instagram", "tiktok", "youtube"] as const) for (let d = 0; d < 95; d++) expect(reached(p, d + 1)).toBeGreaterThanOrEqual(reached(p, d));
    expect(reached("instagram", NaN)).toBe(0.3);
  });

  it("follower growth doesn't lift newer posts: each is compared with the 30 days before it", () => {
    const old = Array.from({ length: 8 }, (_, i) => post({ days: 80 + i, metrics: { views: 100, saves: 10, shares: 10, comments: 10 } }));
    const recent = Array.from({ length: 8 }, (_, i) => post({ days: 20 + i, metrics: { views: 1000, saves: 100, shares: 100, comments: 100 } }));
    const now = post({ days: 15, metrics: { views: 1000, saves: 100, shares: 100, comments: 100 } });
    expect(scorePost(now, [...old, ...recent])).toBeLessThan(110);
  });

  it("missing metrics: the part is left out, no numbers or no peers means no score", () => {
    const peers = typical(6, { platform: "tiktok", metrics: { views: 1000, shares: 10, comments: 10 } });
    const s = scorePost(post({ platform: "tiktok", metrics: { views: 1000, shares: 10, comments: 10 } }), peers)!;
    expect(Math.abs(s - 100)).toBeLessThan(5);
    expect(scorePost(post({ metrics: null }), typical(6))).toBeNull();
    expect(scorePost(post(), [])).toBeNull();
    expect(scorePost(post({ type: "story" }), typical(6))).toBeNull();
    expect(compareMetric(post({ metrics: { views: 5 } }), typical(6), "saves")).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });
});

const unit = (theme: string, score: number, hook: string | null = null): Unit => ({ postId: `u${++seq}`, theme, hookStyle: hook, score });
const learn = (u: Unit[], history: WeightRow[] = [], day = "2027-03-01") => nextWeights({ units: u, history, day, themes: ["trending", "a", "b", "c", "d"], trending: "trending" });
const w = (rows: WeightRow[], key: string) => rows.find((r) => r.key === key)!.weight;
const three = (theme: string, score: number, hook: string | null = null) => [1, 2, 3].map(() => unit(theme, score, hook));

describe("weights", () => {
  it("nothing moves before 3 themes have 3 posts each", () => {
    expect(learn([...three("a", 300), ...three("b", 50), unit("c", 20), unit("c", 20)]).every((r) => r.weight === 1)).toBe(true);
    const r = learn([...three("a", 300), ...three("b", 50), ...three("c", 100), unit("d", 400), unit("d", 400)]);
    expect(w(r, "a")).toBeCloseTo(1.1);
    expect(w(r, "b")).toBeCloseTo(0.9);
    expect(w(r, "d")).toBe(1);
    expect(r.find((x) => x.key === "d")!.reason).toMatch(/2 posts, not enough/);
  });

  it("a carousel counts once, averaged over Instagram and TikTok, and not in its first 48 h", () => {
    const u = units([post({ id: "x", score: 200, theme: "a" }), post({ id: "x", platform: "tiktok", score: 100, theme: "a" }), post({ id: "y", days: 1, score: 200, theme: "a" }), post({ id: "z", type: "recap", score: 200 }), post({ id: "old", days: 130, score: 200 })], NOW);
    expect(u).toEqual([{ postId: "x", theme: "a", hookStyle: null, score: 150 }]);
  });

  it("at most 10% a day and 25% in 7 days, never near zero, and a same-day rerun moves nothing twice", () => {
    const u = [...three("a", 400), ...three("b", 1), ...three("c", 100)];
    let history: WeightRow[] = [];
    const a: number[] = [1];
    const b: number[] = [1];
    for (let i = 0; i < 120; i++) {
      const day = new Date(Date.parse("2027-01-01") + i * DAY).toISOString().slice(0, 10);
      const rows = learn(u, history, day);
      expect(learn(u, [...history, ...rows], day)).toEqual(rows);
      history = [...history, ...rows];
      a.push(w(rows, "a"));
      b.push(w(rows, "b"));
    }
    for (const s of [a, b])
      for (let i = 1; i < s.length; i++) {
        expect(Math.abs(s[i] / s[i - 1] - 1)).toBeLessThanOrEqual(0.1 + 1e-9);
        if (i >= 7) expect(Math.abs(s[i] / s[i - 7] - 1)).toBeLessThanOrEqual(0.25 + 1e-9);
      }
    expect(a.at(-1)).toBeCloseTo(2.5); // 400 pulled halfway to typical by the small sample
    expect(a.at(-1)).toBeLessThanOrEqual(MAX_WEIGHT);
    expect(Math.min(...b)).toBeGreaterThanOrEqual(MIN_WEIGHT);
  });

  it("hook styles: Trending Today's hooks don't count, changes are listed with their reason", () => {
    const rows = learn([...three("trending", 400, "list"), ...three("a", 200, "saving"), ...three("b", 50, "benefit")]);
    expect(w(rows, "list")).toBe(1);
    expect(w(rows, "saving")).toBeCloseTo(1.1);
    expect(weightChanges(rows, [])).toContainEqual({ dim: "hook", key: "saving", from: 1, to: 1.1, why: "3 posts, average 200, change capped" });
  });
});

describe("picking the day's theme", () => {
  const ids = THEMES.map((t) => t.id);
  const slot = (i: number) => {
    const at = new Date(Date.parse("2027-03-01T06:21:00Z") + i * DAY);
    return { id: `daily-${at.toISOString().slice(0, 10)}-0621`, at };
  };
  const weights: Weight[] = ids.map((key, i) => ({ key, weight: i === 2 ? 2 : i === 5 ? 1.5 : 0.8, samples: i < 8 ? 4 : 0 }));

  it("without proven winners it is exactly the rotation", () => {
    for (const last of [null, ...ids]) {
      expect(planOrder({ last, slotId: "daily-2027-03-01-0621", at: NOW, weights: [], used: [] })).toEqual({ order: themeOrder(last), mode: "rotation" });
      expect(planOrder({ last, slotId: "x", at: NOW, weights: ids.map((key) => ({ key, weight: 1.5, samples: 2 })), used: [] }).mode).toBe("rotation");
    }
  });

  it("any weights, even broken ones: always the same themes, never yesterday's", () => {
    const bad: Weight[] = [{ key: "__proto__", weight: 9, samples: 9 }, { key: "made-up", weight: 9, samples: 9 }, { key: ids[1], weight: NaN, samples: 5 }, { key: ids[2], weight: 1e9, samples: 5 }, { key: ids[3], weight: -4, samples: -1 }, { key: ids[4], weight: "2" as never, samples: 5 }];
    for (const ws of [weights, bad])
      for (let i = 0; i < 60; i++) {
        const last = ids[i % ids.length];
        const { order } = planOrder({ last, slotId: slot(i).id, at: slot(i).at, weights: ws, used: [{ theme: ids[2], at: "nonsense" }] });
        expect(order.map((t) => t.id).sort()).toEqual(ids.filter((x) => x !== last).sort());
      }
  });

  it("about 70% proven, 30% exploring the least tested; every theme still comes round, winners more often", () => {
    const used: { theme: string; at: string }[] = [];
    const modes: Record<string, number> = {};
    for (let i = 0; i < 365; i++) {
      const s = slot(i);
      const p = planOrder({ last: used.at(-1)?.theme ?? null, slotId: s.id, at: s.at, weights, used });
      modes[p.mode] = (modes[p.mode] ?? 0) + 1;
      if (p.mode === "explore") {
        const lastUse = used.findLastIndex((u) => u.theme === p.order[0].id);
        expect(weights.find((x) => x.key === p.order[0].id)!.samples === 0 || lastUse < 0 || i - lastUse > 45).toBe(true);
      }
      used.push({ theme: p.order[0].id, at: s.at.toISOString() });
    }
    const share = Array.from({ length: 2000 }, (_, i) => roll(slot(i).id)).filter((x) => x < EXPLOIT_SHARE).length / 2000;
    expect(share).toBeGreaterThan(0.66);
    expect(share).toBeLessThan(0.74);
    expect(modes.explore / 365).toBeGreaterThan(0.2);
    expect(modes.explore / 365).toBeLessThan(0.4);
    const count = (id: string) => used.filter((u) => u.theme === id).length;
    for (const id of ids) expect(count(id)).toBeGreaterThan(0);
    expect(count(ids[2])).toBeGreaterThan(365 / ids.length);
    used.forEach((u, i) => i && expect(u.theme).not.toBe(used[i - 1].theme));
  });

  it("reads the newest weights; off, no table, old weights or any error is the plain rotation", async () => {
    const db = sqliteDb();
    const s = { id: Array.from({ length: 50 }, (_, i) => slot(i).id).find((x) => roll(x) < 0.7)!, at: slot(0).at };
    const plain = { order: themeOrder("trending"), mode: "rotation", hookStyle: null };
    const logs: unknown[] = [];
    expect(await planDaily(db, s, "trending", { cfg: () => ON, log: (...a) => logs.push(...a) })).toEqual(plain);
    expect(String(logs[0])).toMatch(/plain rotation: no such table/);
    applyMigrations(db);
    expect(await planDaily(db, s, "trending", { cfg: () => ON })).toEqual(plain);
    const save = (day: string) => db.run("INSERT INTO learn_weights VALUES (?, 'theme', ?, 2, 5, 'x')", [day, ids[7]]);
    await save("2027-01-01");
    expect(await planDaily(db, s, "trending", { cfg: () => ON })).toEqual(plain);
    await save("2027-03-01");
    const p = await planDaily(db, s, "trending", { cfg: () => ON });
    expect([p.mode, p.order[0].id]).toEqual(["proven", ids[7]]);
    expect(await planDaily(db, s, "trending", { cfg: () => OFF })).toEqual(plain);
    expect(await planDaily(db, s, "trending", { cfg: () => parseLearningConfig({ learning: "maybe" }) })).toEqual(plain);
  });
});

describe("hook styles", () => {
  it("every theme hook has a style; a preferred style only picks among the theme's own hooks", () => {
    for (const t of THEMES) for (const h of t.hooks) expect(HOOK_STYLES).toContain(hookStyle(h));
    const t = THEMES.find((x) => new Set(x.hooks.map(hookStyle)).size > 1)!;
    const style = hookStyle(t.hooks[1]);
    expect(t.hooks).toContain(styledHook(t.hooks, style, 7));
    expect(styledHook([], style, 1)).toBeNull();
    expect(styledHook(t.hooks, null, 1)).toBeNull();
    const repos = [1, 2, 3, 4, 5].map((id) => ({ id, owner: "o", name: `r${id}`, description: "Syncs your notes across devices and works offline", summary: null, summarySource: null, language: null, topics: [], stars: 1000, gained: 5, spark: [], avatarUrl: null, createdAt: null }));
    const headline = templateCopy(repos as never, "daily", "daily-2027-03-01-0621", NOW, undefined, t, style).headline;
    expect(t.hooks).toContain(headline);
    expect(hookStyle(headline)).toBe(style);
  });

  it("only proven styles are preferred, and the hook rules still reject a bad hook", () => {
    const ws = [{ key: "saving", weight: 1.5, samples: 5 }, { key: "evil", weight: 3, samples: 9 }];
    const picks = Array.from({ length: 200 }, (_, i) => planHook(`s${i}`, ws));
    expect(new Set(picks)).toEqual(new Set(["saving", null]));
    expect(planHook("s1", [{ key: "saving", weight: 0.9, samples: 5 }])).toBeNull();
    expect(themeHookErrors(themeById("free-alternatives")!, "Free repos that earn $5,000 a month", 5).length).toBeGreaterThan(0);
  });
});

const reel = (over: Parameters<typeof post>[0]) => post({ type: "reel", folder: over?.id, metrics: { views: 1000, saves: 20, shares: 10, comments: 10, likes: 50, avgWatch: 8 }, ...over });

describe("insights and brief", () => {
  const peers = Array.from({ length: 6 }, (_, i) => reel({ id: `gitrepos_insta_00${i}`, days: 12 + i, theme: "claude-mcp" }));
  const star = [reel({ id: "gitrepos_insta_020", days: 3, title: "Claude plugins", theme: "claude-mcp", metrics: { views: 2100, saves: 60, shares: 12, comments: 2, likes: 50, avgWatch: 9 } }), reel({ id: "gitrepos_insta_020", days: 3, platform: "youtube", metrics: null })];

  it("one plain line each for what worked and what didn't, with numbers against our median", () => {
    const r = insight(star, [...peers, ...star], NOW);
    expect(r.folder).toBe("gitrepos_insta_020");
    expect(r.worked).toMatch(/^Saves on Instagram \(60, typical \d+\), \d\.\dx our median\.$/);
    expect(r.didnt_work).toMatch(/^Comments on Instagram \(2, typical \d+\), 0\.\dx our median\.$/);
    expect(r.numbers).toMatch(/^IG 2\.1k views · 60 saves · 12 shares · 2 comments · 50 likes · avg watch 9s \(vs our median: views 2\.\dx, saves \d\.\dx, watch 1\.1x\) \| YT no numbers yet$/i);
    for (const t of [r.worked, r.didnt_work, r.numbers]) expect(t).not.toContain("\n");
    expect(insight([star[1]], peers, NOW).worked).toBe("No numbers yet.");
    expect(insight([star[0]], [], NOW).worked).toBe("Too few numbers to compare yet.");
  });

  it("covers live reels of the last 7 days only", () => {
    expect(insightRows([...peers, ...star, post({ days: 1 })], NOW).map((r) => r.folder)).toEqual(["gitrepos_insta_020"]);
  });

  it("brief: top reels with the reason, topics per platform, today's ideas", () => {
    const posts = scoreAll([...peers, ...star]);
    const b = buildBrief({ day: "2027-03-01", now: NOW, posts, ideas: [{ repo: "acme/tool", what: "Runs agents locally", theme: "claude-mcp", gained7d: 1234 }] });
    expect(b.date_uk).toBe("2027-03-01");
    expect(b.platform).toBe("Instagram, YouTube");
    expect(b.brief).toMatch(/1\. gitrepos_insta_020 "Claude plugins": Instagram \d\.\dx\. Why: saves on Instagram \(60/);
    expect(b.brief).toContain("INSTAGRAM");
    expect(b.brief).toContain("1. acme/tool: Runs agents locally. Topic: ");
    expect(b.brief).toContain("+1,234 stars this week. https://github.com/acme/tool");
    const empty = buildBrief({ day: "2027-03-01", now: NOW, posts: [], ideas: [] });
    expect(empty.brief).toContain("No reel has numbers to compare yet.");
    expect(empty.brief).toContain("No safe topic found");
  });

  it("looks for ideas in winning topics first and weak ones last", () => {
    const mk = (theme: string, score: number) => [1, 2, 3].map(() => post({ type: "reel", theme, score }));
    const order = ideaThemes([...mk("claude-mcp", 60), ...mk("hidden-gems", 180)], NOW, ["claude-mcp", "free-alternatives", "hidden-gems"]);
    expect(order).toEqual(["hidden-gems", "free-alternatives", "claude-mcp"]);
  });

  it("matches a caption to a theme by the themes' own words", () => {
    expect(captionTopic("This MCP server plugs into Claude Code", { fullName: null, topics: [] })).toBe("claude-mcp");
    expect(captionTopic("Nothing in particular", { fullName: null, topics: [] })).toBeNull();
  });
});

describe("/latest visits", () => {
  it("compares the 3 hours after a post with the same hours on other days", async () => {
    let body = "";
    const hours = await latestVisits({ account: "acc", token: "t", host: "h", now: NOW, fetchImpl: (async (_u: string, i: RequestInit) => {
      body = String(i.body);
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: [{ sum: { visits: 9 }, dimensions: { datetimeHour: "2027-02-26T02:00:00Z" } }, { sum: { visits: 2 }, dimensions: { datetimeHour: "2027-02-25T02:00:00Z" } }] }] } }, errors: null }));
    }) as never });
    expect(JSON.parse(body).query).toContain('requestPath: "/latest"');
    expect(visitsAround([post({ id: "a", days: 3 })], hours, NOW)).toEqual([{ postId: "a", after: 9, usual: 0.3 }]);
    await expect(latestVisits({ account: "a", token: "t", host: "h", now: NOW, fetchImpl: (async () => new Response(JSON.stringify({ errors: [{ message: "not authorized" }] }))) as never })).rejects.toThrow(/not authorized/);
  });
});

// ---------------------------------------------------------------------------
// A whole run
// ---------------------------------------------------------------------------

async function seeded() {
  const db = sqliteDb();
  applyMigrations(db);
  const iso = NOW.toISOString();
  for (let i = 1; i <= 8; i++) {
    const at = ago(i * 3);
    await db.run("INSERT INTO social_posts (id, kind, slot_at, status, repos, caption, slide_urls, buffer_ids, meta, created_at, updated_at) VALUES (?, 'daily', ?, 'published', '[]', 'cap', '[\"u\"]', ?, ?, ?, ?)", [`daily-${at.slice(0, 10)}-0621`, at, JSON.stringify({ ig: `ig${i}` }), JSON.stringify({ theme: ["claude-mcp", "hidden-gems"][i % 2], headline: "5 [[free]] tools" }), iso, iso]);
    await db.run("INSERT INTO channel_posts (id, mode, post_id, channel, kind, date_uk, slot_at, status, caption, media, buffer_post_id, created_at, updated_at) VALUES (?, 'live', ?, 'tiktok', 'daily', ?, ?, 'PUBLISHED', 'cap', 7, ?, ?, ?)", [`t${i}`, `daily-${at.slice(0, 10)}-0621`, at.slice(0, 10), at, `tt${i}`, iso, iso]);
  }
  return db;
}
const buffer = (metrics: unknown) => ({
  channels: async () => ["ig", "tt"].map((id) => ({ id, organizationId: "o" })) as never,
  gql: async <T,>(_q: string, v?: Record<string, unknown>) => {
    const ch = (v!.input as { filter: { channelIds: string[] } }).filter.channelIds[0];
    return { posts: { edges: Array.from({ length: 8 }, (_, i) => ({ node: { id: `${ch}${i + 1}`, text: "SECRET CAPTION", sentAt: ago((i + 1) * 3), metrics, metricsUpdatedAt: ago(0) } })), pageInfo: { hasNextPage: false, endCursor: null } } } as T;
  },
});
const deps = (db: LearnDeps["db"], over: Partial<LearnDeps> = {}): LearnDeps => ({ db, cfg: ON, now: () => NOW, sleep: async () => {}, dryRun: false, buffer: buffer([{ type: "views", value: 100 }, { type: "saves", value: 5 }]), channels: { instagram: "ig", tiktok: "tt" }, log: null, visits: null, ideas: async () => [], ...over });
const count = async (db: LearnDeps["db"], t: string) => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n;

describe("the nightly run", () => {
  it("stores tagged posts, snapshots, weights and a report; running twice changes nothing", async () => {
    const db = await seeded();
    const a = await runLearning(deps(db));
    expect(a.report.coverage).toEqual({ instagram: { posts: 8, withMetrics: 8, scored: 8 }, tiktok: { posts: 8, withMetrics: 8, scored: 8 } });
    expect(await count(db, "learn_posts")).toBe(16);
    expect(await count(db, "learn_snapshots")).toBe(16);
    const f = JSON.parse((await db.first<{ features: string }>("SELECT features FROM learn_posts WHERE buffer_post_id = 'ig1'"))!.features);
    expect(f).toMatchObject({ theme: "hidden-gems", hookStyle: "saving", slides: 1, captionLength: 3 });
    const weights = await db.all("SELECT * FROM learn_weights");
    expect(weights).toHaveLength(THEMES.length + HOOK_STYLES.length);
    await runLearning(deps(db));
    expect(await db.all("SELECT * FROM learn_weights")).toEqual(weights);
    expect(await count(db, "learn_snapshots")).toBe(16);
    expect(await count(db, "learn_reports")).toBe(1);
  });

  it("missing metrics or a changed API: flagged, never thrown, stored numbers kept", async () => {
    const db = await seeded();
    await runLearning(deps(db));
    const gone = await runLearning(deps(db, { buffer: buffer(null) }));
    expect(gone.report.problems).toContain("instagram metrics missing: Buffer has none for any of 8 posts");
    expect(gone.report.coverage.instagram!.withMetrics).toBe(8);
    const broken = await runLearning(deps(db, { buffer: { channels: async () => Promise.reject(new Error("Buffer HTTP 500")), gql: async () => Promise.reject(new Error("x")) } }));
    expect(broken.report.problems[0]).toBe("collecting metrics: Buffer HTTP 500");
    expect(broken.status).toBe("failed");
  });

  it("off: weights are frozen, the rest goes on", async () => {
    const db = await seeded();
    const r = await runLearning(deps(db, { cfg: OFF }));
    expect(r.report.learning).toBe("off");
    expect(await count(db, "learn_weights")).toBe(0);
    expect(await count(db, "learn_reports")).toBe(1);
  });

  it("a dry run writes nothing", async () => {
    const db = await seeded();
    const r = await runLearning(deps(db, { dryRun: true }));
    expect(r.report.coverage.instagram!.scored).toBe(8);
    for (const t of ["learn_posts", "learn_snapshots", "learn_weights", "learn_reports", "learn_log_backups"]) expect(await count(db, t)).toBe(0);
  });

  it("the public report and summary hold no captions, brief or raw numbers", async () => {
    const db = await seeded();
    const r = await runLearning(deps(db, { ideas: async () => [{ repo: "secret/idea", what: "SECRET IDEA", theme: TRENDING, gained7d: 1 }] }));
    const row = (await db.first<{ public: string; private: string }>("SELECT public, private FROM learn_reports"))!;
    for (const t of [row.public, reportLines(r, false).join("\n")]) expect(t).not.toMatch(/secret|views/i);
    expect(row.private).toContain("SECRET IDEA");
  });

  it("only ever writes learn_* tables", () => {
    const files = [...readdirSync("lib/learning").map((f) => `lib/learning/${f}`), "jobs/learn.ts", "jobs/lib/reel-ideas.ts"];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/\b(?:INSERT(?: OR \w+)? INTO|DELETE FROM|UPDATE|REPLACE INTO|DROP TABLE|ALTER TABLE)\s+([a-z_]+)/g)) expect(m[1], f).toMatch(/^learn_/);
      if (f !== "jobs/learn.ts") expect(src, f).not.toMatch(/writeFile|appendFile/);
      expect(src, f).not.toMatch(/createPost|deletePost|pushToChannels/);
    }
  });
});

describe("reel topics", () => {
  it("only repos that pass the spam guard and content filter and weren't in a reel lately", async () => {
    const db = sqliteDb();
    applyMigrations(db);
    const add = (id: number, name: string, description: string, gained: number) =>
      db.run("INSERT INTO repos (id, owner, name, full_name, description, topics, stars, created_at, gained_24h, gained_7d, updated_at) VALUES (?, ?, ?, ?, ?, '[\"mcp\"]', 5000, '2025-01-01T00:00:00Z', 50, ?, ?)", [id, `o${id}`, name, `o${id}/${name}`, description, gained, NOW.toISOString()]);
    await add(1, "casino", "MCP server for Claude Code that plays casino gambling games for you", 900);
    await add(2, "spammy", "MCP server for Claude Code that manages your notes and tasks", 800);
    await add(3, "used", "MCP server for Claude Code that reads your calendar and mail", 700);
    await add(4, "good", "MCP server for Claude Code that maps your whole codebase", 600);
    await db.run("INSERT INTO reels_journal (folder, channel_id, mode, date_uk, slot, status, repo_url, created_at, updated_at) VALUES ('f', 'c', 'live', '2027-02-20', 'evening', 'PUBLISHED', 'https://github.com/o3/used', '', '')");
    const checked: number[] = [];
    // GitHub answers for every repo but o2/spammy: without a spam verdict a repo is never suggested.
    const gh = { enabled: true, spamErrors: [], spamSignals: async (l: { id: number }[]) => (checked.push(...l.map((x) => x.id)), new Map(l.filter((x) => x.id !== 2).map((x) => [x.id, signals()]))) };
    const ideas = await reelIdeas(db, gh as never, NOW, ["claude-mcp", "claude-mcp"]);
    expect(ideas).toEqual([{ repo: "o4/good", what: "MCP server for Claude Code that maps your whole codebase", theme: "claude-mcp", gained7d: 600 }]);
    expect(checked).not.toContain(3);
    expect(await reelIdeas(db, null, NOW, ["claude-mcp"])).toEqual([]);
  });
});
