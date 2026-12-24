/** Competitors part of the learning run: saved pages with invented posts, never live Instagram. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { guardFor, safeLine } from "@/lib/competitors/analyse";
import { MAX_CHARS, NOT_READ } from "@/lib/competitors/brief";
import { competitorsConfig, parseCompetitorsConfig, type CompetitorsConfig } from "@/lib/competitors/config";
import { briefPart } from "@/lib/competitors/part";
import { competitorLines, dueAccounts, parseAccount, runCompetitors, type CompetitorDeps } from "@/lib/competitors/run";
import { readSite, robotsAllows, SiteError, trendingRepos } from "@/lib/competitors/site";
import { accountStats, linkedRepos, projectNames, type KnownRepo } from "@/lib/competitors/stats";
import { latestPosts, saveAnalysis, savePosts, saveRead } from "@/lib/competitors/store";
import type { CompetitorPost } from "@/lib/competitors/types";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { buildBrief } from "@/lib/learning/brief";
import { runLearning, type LearnDeps } from "@/lib/learning/run";
import { CONTENT_FILTER } from "@/lib/social/config";

const DAY = 86_400_000;
const NOW = new Date("2026-12-26T02:05:00Z");
const TODAY = "2026-12-26";
const FIXTURES = "tests/fixtures/competitors";
const READER = "jobs/competitors/read.py";
const CFG: CompetitorsConfig = { competitors: "on", accounts: ["acme.demo", "beta.demo"], posts: 12, site: "https://demo.test/" };

const dirs: string[] = [];
const tempDir = () => (dirs.push(mkdtempSync(join(tmpdir(), "competitors-"))), dirs.at(-1)!);
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Pages = Record<string, string | { error: string }>;
const PAGES = JSON.parse(readFileSync(`${FIXTURES}/pages.json`, "utf8")) as Pages;
interface Read { followers: number | null; error: string | null; posts: Record<string, unknown>[] }
function parse(change: Pages = {}, posts = 12): Read {
  const file = join(tempDir(), "pages.json");
  writeFileSync(file, JSON.stringify({ ...PAGES, ...change }));
  return JSON.parse(execFileSync("python3", ["-I", READER, "parse", file, String(posts), "acme.demo"], { encoding: "utf8" })) as Read;
}

describe("the reader (jobs/competitors/read.py)", () => {
  it("maps a post: the higher view number, null for what isn't public, hashtags once", () => {
    const r = parse();
    expect(r).toMatchObject({ followers: 2000, error: null });
    expect(r.posts).toHaveLength(4);
    expect(r.posts[0]).toMatchObject({ shortcode: "AAAAAAAAAA1", type: "reel", date: "2026-12-23T04:26:40Z", views: 50000, likes: 900, comments: 12, hashtags: ["opensource", "maps"] });
    expect(r.posts[1]).toMatchObject({ views: 4000, comments: 0 });
    expect(r.posts[2]).toMatchObject({ type: "carousel", views: null, likes: 120 });
    expect(r.posts[3]).toMatchObject({ type: "photo", views: null, likes: null, comments: 2, caption: "" });
    expect(parse({}, 2).posts).toHaveLength(2);
  });

  it("a refusal ends the pass and keeps what was read; a changed page or no Reels tab costs only itself", () => {
    expect(parse({ "acme.demo/": { error: "login_wall" } })).toEqual({ followers: null, posts: [], error: "login_wall" });
    const blocked = parse({ "p/AAAAAAAAAA2/": { error: "http_429" } });
    expect([blocked.posts.length, blocked.error]).toEqual([1, "http_429"]);
    const odd = parse({ "p/AAAAAAAAAA2/": "<html></html>" });
    expect([odd.posts.length, odd.error]).toEqual([3, "page_changed"]);
    const views = parse({ "acme.demo/reels/": "<html></html>" });
    expect([views.posts[0].views, views.posts[1].views, views.error]).toEqual([47000, null, "no_views"]);
    expect(parse({ "acme.demo/": "<html></html>" }).error).toBe("page_changed");
  });

  it("Camoufox: same pages through a browser, only what Instaloader didn't get, stops at the login page", () => {
    const out = join(tempDir(), "out.json");
    writeFileSync(out, JSON.stringify({ "beta.demo": { posts: [{}], method: "instaloader" }, "acme.demo": { posts: [], error: "http_401", tried: ["instaloader"] } }));
    const run = (loginAt: string) => {
      const code = `
import json, runpy, sys, types
pages = json.load(open(${JSON.stringify(`${FIXTURES}/pages.json`)}))
class Page:
    url = ""
    def route(self, *a): pass
    def goto(self, url, **k):
        path = url.replace("https://www.instagram.com/", "")
        self.url = "https://www.instagram.com/accounts/login/" if path == ${JSON.stringify(loginAt)} else url
        return types.SimpleNamespace(status=200 if path in pages else 404, text=lambda: pages[path])
class Camoufox:
    def __init__(self, **k): pass
    def __enter__(self): return types.SimpleNamespace(new_page=Page)
    def __exit__(self, *a): pass
mod = lambda n, **k: sys.modules.__setitem__(n, types.SimpleNamespace(**k))
mod("camoufox"); mod("camoufox.sync_api", Camoufox=Camoufox); mod("playwright"); mod("playwright.sync_api", Error=type("Error", (Exception,), {}))
import time; time.sleep = lambda s: None
sys.argv = ["read.py", "camoufox", ${JSON.stringify(out)}, "12", "beta.demo", "acme.demo", "zeta.demo"]
runpy.run_path(${JSON.stringify(READER)}, run_name="__main__")`;
      const log = execFileSync("python3", ["-I", "-c", code], { encoding: "utf8" });
      return { log, out: JSON.parse(readFileSync(out, "utf8")) as Record<string, Read & { method: string; tried: string[] }> };
    };
    const blocked = run("acme.demo/");
    expect(blocked.log).toBe("camoufox acme.demo: 0 posts, login_wall\ncamoufox zeta.demo: 0 posts, login_wall\n");
    const ok = run("");
    expect(ok.log).toBe("camoufox acme.demo: 4 posts\ncamoufox zeta.demo: 0 posts, not_found\n");
    expect(ok.out["beta.demo"].method).toBe("instaloader");
    expect(ok.out["acme.demo"].posts).toEqual(parse().posts);
  });

  it("can't log in: no login, session, cookie or password code, and no secrets in its containers", () => {
    const code = readFileSync(READER, "utf8").replace(/"""[\s\S]*?"""|#.*$/gm, "").replaceAll("LoginRequiredException", "").replaceAll('"login_wall"', "").replaceAll('"/accounts/login"', "");
    expect(code).not.toMatch(/login|session|cookie|password|credential|sessionid|environ/i);
    expect(code).toMatch(/max_connection_attempts=1/);
    const steps = readFileSync(".github/workflows/learn.yml", "utf8").split(/\n {6}- /);
    const readers = steps.filter((s) => s.includes("docker run"));
    expect(readers).toHaveLength(2);
    for (const s of readers) expect(s).not.toMatch(/secrets\.|docker run[^\n]*(?: -e | --env)/);
    for (const s of steps.filter((x) => /Competitors:/.test(x.split("\n")[0]))) {
      expect(s).toContain("continue-on-error: true");
      expect(s).toContain("timeout-minutes:");
    }
    expect(steps.join()).not.toContain("upload-artifact");
    for (const f of ["instaloader", "camoufox"]) expect(readFileSync(`jobs/competitors/requirements-${f}.txt`, "utf8")).toContain("--hash=sha256:");
  });
});

describe("config", () => {
  it("the real one is valid; handles that could reach a shell are refused", () => {
    expect(competitorsConfig().accounts).toEqual(["aiwithbibek", "gittrend.io"]);
    for (const accounts of [["a b"], ["$(x)"], ["-rf"], ["@a"], ["a", "a"]]) expect(() => parseCompetitorsConfig({ ...CFG, accounts })).toThrow(/accounts/);
    expect(() => parseCompetitorsConfig({ ...CFG, posts: 50 })).toThrow(/posts/);
    expect(() => parseCompetitorsConfig({ ...CFG, site: "http://x.y" })).toThrow(/https/);
  });
});

describe("the trending page", () => {
  const html = readFileSync(`${FIXTURES}/trending.html`, "utf8");
  const robots = "User-Agent: BadBot\nDisallow: /\n\nUser-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /search?\nDisallow: /*.pdf$";
  const site = (r: Response, page = new Response(html)) => (async (u: string) => (String(u).endsWith("/robots.txt") ? r : page)) as unknown as typeof fetch;

  it("robots.txt: our group or *, the longest rule wins", () => {
    for (const [agent, path, ok] of [["gitrepos-pipeline (+x)", "/", true], ["gitrepos-pipeline", "/api/x", false], ["gitrepos-pipeline", "/search?q=1", false], ["gitrepos-pipeline", "/a.pdf", false], ["gitrepos-pipeline", "/a.pdf.html", true], ["BadBot/1.0", "/", false]] as const) expect(robotsAllows(robots, agent, path), path).toBe(ok);
    expect(robotsAllows("User-agent: gitrepos-pipeline\nUser-agent: other\nDisallow: /", "gitrepos-pipeline (+x)", "/")).toBe(false);
    expect(robotsAllows("", "x", "/")).toBe(true);
  });

  it("lists the repos, and says why it couldn't", async () => {
    expect(trendingRepos(html)).toEqual(["acme/zebrakit", "acme/casino-bot"]);
    expect(await readSite(CFG.site, "gitrepos-pipeline", site(new Response(robots)))).toHaveLength(2);
    expect(await readSite(CFG.site, "x", site(new Response("", { status: 404 })))).toHaveLength(2);
    const code = async (f: typeof fetch) => readSite(CFG.site, "x", f).then(() => null, (e: SiteError) => e.code);
    expect(await code(site(new Response("User-agent: *\nDisallow: /")))).toBe("robots");
    expect(await code(site(new Response("", { status: 503 })))).toBe("robots");
    expect(await code(site(new Response(robots), new Response("", { status: 403 })))).toBe("http_403");
    expect(await code(site(new Response(robots), new Response("<html></html>")))).toBe("page_changed");
    expect(await code((async () => Promise.reject(new Error("x"))) as never)).toBe("network");
  });
});

let seq = 0;
const post = (over: Partial<CompetitorPost> = {}): CompetitorPost => ({ account: "acme.demo", shortcode: `S${String(++seq).padStart(8, "0")}`, type: "reel", postedAt: "2026-12-20T17:10:00.000Z", caption: "Plain words here", views: 1000, likes: 10, comments: 1, hashtags: [], day: TODAY, ...over });
const stats = (posts: CompetitorPost[], known = new Map<string, KnownRepo>()) => accountStats({ account: "acme.demo", followers: 2000, posts, known, byName: new Map(), now: NOW });

describe("numbers", () => {
  it("reels by views against their own median and followers, carousels by likes + comments, new posts left out", () => {
    const s = stats([...[500, 1000, 1000, 1500, 4000].map((views) => post({ views })), post({ views: 90_000, postedAt: "2026-12-25T12:00:00Z" }), post({ type: "carousel", views: null, likes: 50 })]);
    expect(s.medianViews).toBe(1000);
    expect(s.medianViewsPerFollower).toBe(0.5);
    expect(s.top.map((p) => [p.ratio, p.viewsPerFollower])).toEqual([[4, 2], [1.5, 0.75]]);
    expect(s.posts.filter((p) => p.ratio === null)).toHaveLength(2);
    expect(s.hours).toEqual(["17:00"]);
    expect(s.formats).toEqual({ reel: 6, carousel: 1 });
    expect(stats([post(), post()]).medianViews).toBeNull();
    expect(stats([...Array.from({ length: 5 }, (_, i) => post({ type: "carousel", views: null, likes: i * 10, comments: 0 }))]).top[0].ratio).toBe(2);
    expect(stats(Array.from({ length: 6 }, () => post({ views: null }))).medianViews).toBeNull();
  });

  it("finds repos by link and by project name", () => {
    expect(linkedRepos("See https://github.com/Acme/Zebra.Kit. and github.com/a/b.git")).toEqual(["acme/zebra.kit", "a/b"]);
    expect(projectNames("ZebraKit and yt-dlp beat Photoshop, says @SomeOne #OpenThing")).toEqual(["zebrakit", "yt-dlp"]);
  });
});

describe("what Gemini may add", () => {
  const g = guardFor(["Turns any messy folder into a clean searchable library overnight"], ["acme/zebrakit"], CONTENT_FILTER);
  const ok = (s: unknown) => safeLine(s, g, '{"x":2.5,"y":12000}');
  it("keeps a plain line, drops copies, links, handles, unknown repos, made-up numbers and filtered words", () => {
    expect(ok("Short demos at 2.5 times their median, 12,000 views.")).toBe("Short demos at 2.5 times their median, 12,000 views.");
    expect(ok("Shows acme/ZebraKit in use.")).not.toBeNull();
    for (const bad of ["It turns any MESSY folder into a clean library.", "Look at https://x.y for more", "Visit gittrend.io daily", "Ask @someone about it", "Shows evil/repo in use", "Gets 9 times the views", "Play casino games with it", 7, "x"]) expect(ok(bad), String(bad)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

async function database() {
  const db = sqliteDb();
  applyMigrations(db);
  const repo = (id: number, name: string, description: string, over = "0") =>
    db.run(`INSERT INTO repos (id, owner, name, full_name, description, language, topics, stars, is_spam, updated_at) VALUES (?, 'acme', ?, ?, ?, 'Rust', '["maps"]', 5000, ${over}, '')`, [id, name, `acme/${name.toLowerCase()}`, description]);
  await repo(1, "ZebraKit", "Draws maps from spreadsheets");
  await repo(2, "casino-bot", "Casino gambling bot");
  await repo(3, "spam-kit", "Fine text", "1");
  return db;
}
/** Four saved posts plus older reels, so there is a median. */
const older = Array.from({ length: 4 }, (_, i) => ({ shortcode: `OLDER${i}`, type: "reel", date: "2026-12-10T12:00:00Z", caption: `Older reel ${i}, an MCP server for Claude Code, see https://github.com/new/thing${i}`, views: 4000, likes: 40, comments: 0, hashtags: [] }));
const output = () => ({ "acme.demo": { ...parse(), posts: [...parse().posts, ...older], method: "instaloader" }, "beta.demo": { followers: null, posts: [], error: "login_wall", method: "camoufox" } });
const gemini = (answer: string | null) => ({ apiKey: "k", retryMs: 0, fetchImpl: (async () => (answer === null ? new Response("no", { status: 500 }) : new Response(JSON.stringify({ output_text: answer })))) as never });
const deps = (db: CompetitorDeps["db"], over: Partial<CompetitorDeps> = {}): CompetitorDeps => ({ db, cfg: CFG, now: () => NOW, dryRun: false, output: null, site: async () => ["acme/zebrakit", "acme/casino-bot", "acme/spam-kit"], filter: CONTENT_FILTER, gemini: gemini(null), ...over });
const TABLES = ["competitor_reads", "competitor_posts", "competitor_repos", "competitor_analysis"];
const count = async (db: CompetitorDeps["db"], t: string) => (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n;

describe("the competitors step", () => {
  it("stores posts, keeps the reason for the one it couldn't read, and suggests only safe repos", async () => {
    const db = await database();
    expect(await dueAccounts(db, CFG, NOW, false)).toEqual(CFG.accounts);
    const r = (await runCompetitors(deps(db, { output: output() })))!;
    expect(r.reads).toMatchObject([
      { source: "instagram:acme.demo", status: "ok", method: "instaloader", posts: 8, followers: 2000 },
      { source: "instagram:beta.demo", status: "failed", method: "camoufox", posts: 0, reason: "login_wall" },
      { source: "site:demo.test", status: "ok", posts: 3 },
    ]);
    expect(await count(db, "competitor_posts")).toBe(8);
    expect(await count(db, "competitor_repos")).toBe(3);
    const text = (await briefPart(db, TODAY))!;
    expect(text).toBe(r.text);
    expect(text).toContain("@beta.demo\nInstagram couldn't be read today.");
    expect(text).toContain("Repos they show and we haven't (check before use): acme/zebrakit.");
    expect(text).toContain("not in our data, so unchecked: new/thing0, new/thing1");
    expect(text).toMatch(/1\. Reel( on [^:]+)?: 13x their median \(50k views, 25x their followers\)/);
    expect(text).not.toMatch(/casino|spam-kit|purple maps|quokka/i);
  });

  it("reads each account once a day, also after a failure or a crash", async () => {
    const db = await database();
    await dueAccounts(db, CFG, NOW, false);
    expect(await dueAccounts(db, CFG, new Date(NOW.getTime() + 3_600_000), false)).toEqual([]);
    const crashed = (await runCompetitors(deps(db)))!;
    expect(crashed.reads[0]).toMatchObject({ status: "failed", reason: "no_output" });
    let asked = 0;
    const again = (await runCompetitors(deps(db, { output: output(), site: async () => (asked++, []) })))!;
    expect([again.brief, asked, await count(db, "competitor_posts")]).toEqual(["there already", 0, 0]);
    expect(await dueAccounts(db, CFG, new Date(NOW.getTime() + DAY), false)).toEqual(CFG.accounts);
    expect(await dueAccounts(db, { ...CFG, competitors: "off" }, new Date(NOW.getTime() + 2 * DAY), false)).toEqual([]);
  });

  it("nothing read at all: one line", async () => {
    const db = await database();
    const r = (await runCompetitors(deps(db, { site: async () => Promise.reject(new SiteError("http_503")) })))!;
    expect(r.text).toBe(NOT_READ);
    expect(r.reads.at(-1)).toMatchObject({ status: "failed", reason: "http_503" });
  });

  it("a dry run writes nothing", async () => {
    const db = await database();
    expect(await dueAccounts(db, CFG, NOW, true)).toEqual(CFG.accounts);
    const r = (await runCompetitors(deps(db, { dryRun: true, output: output() })))!;
    expect(r.text).toContain("@acme.demo (2k followers)");
    for (const t of TABLES) expect(await count(db, t)).toBe(0);
  });

  it("keeps 90 days, and the newest reading of a post counts", async () => {
    const db = await database();
    const p = post({ day: "2026-12-24", views: 1 });
    await savePosts(db, [p, { ...p, day: "2026-12-25", views: 2 }, post({ day: "2026-09-26" }), post({ day: "2026-09-27", postedAt: "2026-09-28T00:00:00Z" })]);
    await saveRead(db, "2026-09-26", { source: "x", status: "ok", method: null, posts: 0, followers: null, reason: null }, NOW);
    await saveAnalysis(db, "2026-09-26", "old", {}, NOW);
    await runCompetitors(deps(db));
    expect((await latestPosts(db, TODAY)).map((x) => x.views)).toEqual([2, 1000]);
    for (const t of TABLES) expect(await db.first(`SELECT 1 FROM ${t} WHERE day < '2026-09-27'`), t).toBeNull();
  });

  it("Gemini's lines go in when clean; copied text never does; without it the numbers stay", async () => {
    const answer = JSON.stringify({ why: ["Clear before and after pictures, probably.", "ZebraKit draws purple maps from plain spreadsheets while you sleep."], hooks: ["Ask what the viewer still does by hand"], topics: ["More map tools", "Try Claude, plugins and MCP because they do"], gaps: ["Nobody explains the licence", "Nobody covers Claude, plugins and MCP", "None of them post carousels"] });
    const r = (await runCompetitors(deps(await database(), { output: output(), gemini: gemini(answer) })))!;
    expect(r.text).toContain("Why, probably: Clear before and after pictures, probably.\n");
    expect(r.text).toContain("Hooks to try:\n- Ask what the viewer still does by hand");
    expect(r.text).toContain("- AI idea, check it: Nobody explains the licence");
    expect(r.text).toContain("- More map tools");
    expect(r.text).not.toMatch(/purple|- Try |Nobody covers|None of them/);
    expect(r.text.length).toBeLessThanOrEqual(MAX_CHARS);
    let calls = 0;
    const busy = { apiKey: "k", retryMs: 0, fetchImpl: (async () => (calls++ % 2 ? new Response(JSON.stringify({ output_text: answer })) : new Response("", { status: 503 }))) as never };
    expect((await runCompetitors(deps(await database(), { output: output(), gemini: busy })))!.notes).toEqual([]);
    expect(calls).toBe(4);
    const without = (await runCompetitors(deps(await database(), { output: output() })))!;
    expect(without.notes).toEqual(["acme.demo: gemini HTTP 500", "comparison: gemini HTTP 500"]);
    expect(without.text).toContain("6 reels");
  });

  it("the public log has counts and codes only; odd reader output can't get into it", async () => {
    const r = await runCompetitors(deps(await database(), { output: output() }));
    expect(competitorLines(r, false).join("\n")).not.toMatch(/zebra|quokka|lantern|2000|2k|50000/i);
    const odd = parseAccount({ error: "SECRET page text <b>", method: "evil", posts: [{ type: "reel" }, null, { type: "x" }] }, "a", TODAY);
    expect(odd).toEqual({ posts: [], read: { source: "instagram:a", status: "failed", method: null, posts: 0, followers: null, reason: "no_posts" } });
  });
});

describe("the learning run", () => {
  const learn = (db: LearnDeps["db"], competitors?: LearnDeps["competitors"]): LearnDeps => ({ db, cfg: { learning: "on" }, now: () => NOW, sleep: async () => {}, dryRun: false, buffer: null, channels: { instagram: "ig" }, log: null, visits: null, ideas: async () => [], competitors });
  const result = async (c?: LearnDeps["competitors"]) => {
    const db = await database();
    const r = await runLearning(learn(db, c));
    const { private: p } = (await db.first<{ private: string }>("SELECT private FROM learn_reports"))!;
    return { r, brief: (JSON.parse(p) as { brief: { brief: string } }).brief.brief, weights: await db.all("SELECT * FROM learn_weights") };
  };

  it("adds the text at the end of the brief, and is otherwise the same whatever happens to it", async () => {
    const plain = await result();
    const withText = await result(async () => "COMPETITORS\nSECRET PATTERN");
    const broken = await result(async () => Promise.reject(new Error("no such table")));
    expect(withText.brief).toBe(`${plain.brief}\n\nCOMPETITORS\nSECRET PATTERN`);
    expect(broken).toEqual(plain);
    expect([withText.r, withText.weights]).toEqual([plain.r, plain.weights]);
    expect(buildBrief({ day: TODAY, now: NOW, posts: [], ideas: [] })).toEqual(buildBrief({ day: TODAY, now: NOW, posts: [], ideas: [], competitors: null }));
  });

  it("without the tables the brief says it wasn't read", async () => {
    expect(await briefPart(sqliteDb(), TODAY)).toBe(NOT_READ);
  });

  it("only writes competitor_* tables", () => {
    for (const f of ["store", "run", "part", "site", "stats", "analyse", "brief", "config"]) {
      const src = readFileSync(`lib/competitors/${f}.ts`, "utf8");
      for (const m of src.matchAll(/\b(?:INSERT(?: OR \w+)? INTO|DELETE FROM|UPDATE)\s+(\S+)/g)) expect(m[1], f).toMatch(/^(competitor_|\$\{t\})/);
      expect(src, f).not.toMatch(/writeFile|appendFile|createPost/);
    }
  });
});
