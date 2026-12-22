/** Launch posts: feed parsing (saved samples), launch rules, fact checks, slots, caption, duplicates. */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { LAUNCHES, parseLaunchesConfig, type LaunchesConfig, type Source } from "@/lib/launches/config";
import { HOW_FALLBACK, LAUNCH_HASHTAGS, launchCaption, launchCopy, lineErrors, shortProduct, validateLaunchCaption } from "@/lib/launches/copy";
import { companyIn, judge, launchKey, launchSlot, quoted, rankLaunches, ruleReject, sameLaunch } from "@/lib/launches/detect";
import { articleText, cleanUrl, parseAnthropicNews, parseFeed, readSource, type FeedItem } from "@/lib/launches/feeds";
import { renderLaunch } from "@/lib/launches/slides";
import { SOCIAL } from "@/lib/social/config";
import { allowedTags } from "@/lib/social/caption";
import { fixedTimes } from "../jobs/extras";

const NOW = new Date("2026-12-22T12:00:00Z");
const fx = (f: string) => readFileSync(`tests/fixtures/launches/${f}`, "utf8");
const src = (id: string) => LAUNCHES.sources.find((s) => s.id === id)!;
const item = (title: string, over: Partial<FeedItem> = {}): FeedItem => ({ source: "x", title, url: "https://openai.com/index/x", publishedAt: NOW, summary: "", categories: [], ...over });
export const gemini = (body: unknown, status = 200) => ({
  apiKey: "k",
  fetchImpl: vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: typeof body === "string" ? body : JSON.stringify(body) }] } }] }), { status })) as unknown as typeof fetch,
});

/** Own config, so switching the real one between dry-run and live never breaks a test. */
const CONFIG: LaunchesConfig = {
  mode: "dry-run",
  window: { start: "09:00", end: "21:30" },
  gapMinutes: 60,
  leadMinutes: 30,
  maxAgeHours: 24,
  companies: [{ name: "OpenAI", aliases: ["OpenAI", "ChatGPT"] }],
  sources: [{ id: "openai-news", label: "openai.com", kind: "feed", official: "OpenAI", url: "https://openai.com/news/rss.xml" }],
};

describe("config", () => {
  it("accepts both modes and rejects bad values", () => {
    for (const mode of ["dry-run", "live"] as const) expect(parseLaunchesConfig({ ...CONFIG, mode }).mode).toBe(mode);
    expect(() => parseLaunchesConfig({ ...CONFIG, mode: "on" })).toThrow(/mode/);
    expect(() => parseLaunchesConfig({ ...CONFIG, gapMinutes: 30 })).toThrow(/60/);
  });
});

describe("feeds", () => {
  it("reads the real RSS and Atom samples", () => {
    const openai = parseFeed(fx("openai.xml"), "o");
    expect(openai).toHaveLength(5);
    expect(openai[0]).toMatchObject({ title: "Introducing OpenAI Voyager", url: "https://openai.com/index/voyager", categories: ["Release"] });
    expect(openai[0].summary).not.toMatch(/[<>]|CDATA/);
    expect(parseFeed(fx("claude-changelog.xml"), "c")).toHaveLength(9);
    expect(parseFeed(fx("techcrunch.xml"), "t")[2].title).toContain("‘editorial lapse’");
    const verge = parseFeed(fx("verge.xml"), "v");
    expect(verge).toHaveLength(3);
    expect(verge[0].url).toBe("https://www.theverge.com/tech/1060822/meta-muse-agent-network-shared-spaces");
  });

  it("reads the anthropic.com news page (dates only)", () => {
    const items = parseAnthropicNews(fx("anthropic-news.html"), "a", NOW);
    expect(items[0]).toMatchObject({ title: "Piloting a speed limit on AI self-improvement", url: "https://www.anthropic.com/news/piloting-a-speed-limit", categories: ["Policy"] });
    expect(items[0].publishedAt.toISOString()).toBe("2026-12-21T17:00:00.000Z");
  });

  it("takes only the item's own text from a changelog page", () => {
    const t = articleText(fx("changelog-page.html"));
    expect(t).toContain("Opus 9 can work for 12 hours");
    expect(t).not.toMatch(/3D model|Admin API|Navigation|Footer/);
  });

  it("cleans URLs, only follows links on the source's own site, and reports a changed format", async () => {
    expect(cleanUrl("https://a.com/x/?utm=1#y")).toBe("https://a.com/x");
    expect(cleanUrl("javascript:alert(1)")).toBeNull();
    const rss = (link: string) => `<rss><item><title>T</title><link>${link}</link><pubDate>Mon, 21 Dec 2026 14:00:00 GMT</pubDate></item></rss>`;
    const f = (body: string) => (async () => new Response(body)) as unknown as typeof fetch;
    expect(await readSource(src("openai-news"), NOW, f(rss("https://evil.example/x")))).toEqual([]);
    expect(await readSource(src("openai-news"), NOW, f(rss("https://openai.com/x")))).toHaveLength(1);
    await expect(readSource(src("openai-news"), NOW, f("<html>challenge</html>"))).rejects.toThrow(/format/);
  });
});

describe("launch rules", () => {
  const news = src("techcrunch-ai");
  const reject = (t: string, s: Source = news, categories: string[] = []) => ruleReject(item(t, { categories }), s, LAUNCHES.companies);

  it("drops rumours, leaks, opinion, funding, stories and other companies", () => {
    for (const t of ["OpenAI is reportedly launching a phone", "Leaked: OpenAI's next model", "OpenAI could launch a browser", "OpenAI plans to release a robot", "OpenAI wants partners for GPT-Ada, a powerful unreleased AI model"]) expect(reject(t), t).toMatch(/rumour/);
    for (const t of ["OpenAI raises $40 billion", "Canva acquires startups working on animation", "OpenAI launches a new funding round"]) expect(reject(t), t).toMatch(/funding|not a launch/);
    for (const t of ["Why OpenAI is wrong about agents", "Is Anthropic restricting AI research?", "How T-Mobile uses Claude"]) expect(reject(t), t).toMatch(/not a launch/);
    expect(reject("Google launches a new model")).toMatch(/none of our companies/);
    expect(reject("Introducing a thing", src("openai-news"), ["Research"])).toMatch(/category/);
  });

  it("keeps real launches, and drops settings changes from the changelog", () => {
    for (const t of ["Canva launches Cora, a new AI assistant, after layoffs and slowing growth", "Canva releases its first image generation model", "Anthropic releases new Sonnet and Opus models with enhanced 3D skills"]) expect(reject(t), t).toBeNull();
    const log = src("claude-changelog");
    const pass = parseFeed(fx("claude-changelog.xml"), log.id).filter((i) => !ruleReject(i, log, LAUNCHES.companies)).map((i) => i.title);
    expect(pass).toEqual(["Introducing Claude 3D Builds, now in beta", "Claude Opus 5.6 and Claude Sonnet 5.6"]);
  });

  it("finds the company by whole word", () => {
    expect(companyIn("New ChatGPT feature", LAUNCHES.companies)?.name).toBe("OpenAI");
    expect(companyIn("Anthropic and OpenAI", LAUNCHES.companies)?.name).toBe("Claude");
    expect(companyIn("Canvas painting", LAUNCHES.companies)).toBeNull();
  });
});

describe("judging", () => {
  const text = "Canva today launched Cora, a new assistant that plans campaigns. It is available to all users.";
  const it1 = item("Canva launches Cora, a new AI assistant");
  const good = { launch: true, big: true, kind: "product", product: "Cora", quote: "Canva today launched Cora, a new assistant", reason: "new product" };
  const run = (b: unknown, i = it1, s = src("techcrunch-canva"), status = 200) => judge(i, s, text, LAUNCHES.companies, gemini(b, status));

  it("accepts a launch named with a word-for-word quote", async () => {
    expect(await run(good)).toMatchObject({ verdict: "launch", company: "Canva", product: "Cora", kind: "product" });
  });

  it("rejects small changes, missing products, rumours and products the title doesn't name", async () => {
    expect(await run({ ...good, big: false })).toMatchObject({ verdict: "no", reason: expect.stringMatching(/minor/) });
    expect(await run({ ...good, launch: false })).toMatchObject({ verdict: "no" });
    expect(await run({ ...good, product: "Canva" })).toMatchObject({ verdict: "no", reason: expect.stringMatching(/product name/) });
    expect(await run({ ...good, product: "Magic Studio" })).toMatchObject({ verdict: "no", reason: expect.stringMatching(/title/) });
    const rumour = await judge(it1, src("techcrunch-canva"), "Canva reportedly launched Cora to some users.", LAUNCHES.companies, gemini({ ...good, quote: "Canva reportedly launched Cora to some users" }));
    expect(rumour).toMatchObject({ verdict: "no", reason: expect.stringMatching(/rumoured/) });
  });

  it("an invented quote is never accepted", async () => {
    expect(await run({ ...good, quote: "Canva proudly released Cora to the world" })).toMatchObject({ verdict: "retry" });
  });

  it("without Gemini only an official 'Introducing X' passes; news waits", async () => {
    expect(await run("", item("Introducing GPT-Live-1.2 with full-duplex video"), src("openai-news"), 503)).toMatchObject({ verdict: "launch", product: "GPT-Live-1.2" });
    expect(await run("", item("Meet Skydive"), src("openai-news"), 503)).toMatchObject({ verdict: "retry" });
    expect(await run("", it1, src("techcrunch-canva"), 503)).toMatchObject({ verdict: "retry" });
  });
});

describe("a product the title doesn't name", () => {
  const voyager = parseFeed(fx("openai.xml"), "openai-news")[0];
  const text = "OpenAI Voyager is a new program for companies and researchers. It gives access to GPT-Ada, our most capable model.";
  const ada = { launch: true, big: true, kind: "product", product: "GPT-Ada", quote: "It gives access to GPT-Ada, our most capable model", reason: "new program" };
  const right = { ...ada, product: "OpenAI Voyager", quote: "OpenAI Voyager is a new program for companies and researchers" };
  /** Answers in order; null is a 503. */
  const run = async (answers: unknown[], i = voyager, s = src("openai-news")) => {
    const prompts: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      prompts.push(String(init.body));
      const a = answers[prompts.length - 1];
      return a ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(a) }] } }] })) : new Response("", { status: 503 });
    }) as unknown as typeof fetch;
    return { v: await judge(i, s, text, LAUNCHES.companies, { apiKey: "k", fetchImpl }), prompts };
  };

  it("asks once more for the title's product: Introducing OpenAI Voyager, named GPT-Ada", async () => {
    const { v, prompts } = await run([ada, right]);
    expect(v).toMatchObject({ verdict: "launch", company: "OpenAI", product: "OpenAI Voyager", reason: "new program" });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("words that appear in the title");
    expect(prompts[1]).toContain("words that appear in the title");
  });

  it("takes the name from an official Introducing title when the second answer doesn't help", async () => {
    for (const second of [ada, null, { ...right, quote: "an invented quote about OpenAI Voyager" }]) {
      const { v, prompts } = await run([ada, second]);
      expect(v).toMatchObject({ verdict: "launch", product: "OpenAI Voyager", reason: expect.stringMatching(/official title/) });
      expect(prompts).toHaveLength(2);
    }
  });

  it("still rejects when the second answer says it isn't a launch, is minor or only planned", async () => {
    expect((await run([ada, { ...right, launch: false }])).v.verdict).toBe("no");
    expect((await run([ada, { ...right, big: false }])).v.verdict).toBe("no");
    expect((await run([ada, { ...right, quote: "OpenAI Voyager is coming soon" }])).v).toMatchObject({ verdict: "no", reason: expect.stringMatching(/planned/) });
  });

  it("never takes the name from a news site's title or another official title", async () => {
    const news = { ...voyager, title: "Introducing OpenAI Voyager" };
    expect((await run([ada, ada], news, src("techcrunch-ai"))).v).toMatchObject({ verdict: "no", reason: "the title doesn't name GPT-Ada" });
    expect((await run([ada, ada], { ...voyager, title: "Meet OpenAI Voyager" })).v.verdict).toBe("no");
    expect((await run([ada, null], { ...voyager, title: "Meet OpenAI Voyager" })).v.verdict).toBe("retry");
    expect((await run([ada, right], news, src("techcrunch-ai"))).v).toMatchObject({ verdict: "launch", product: "OpenAI Voyager" });
  });
});

describe("one post per launch", () => {
  const C = LAUNCHES.companies;
  const same = (a: string, b: string, c = "Claude") => sameLaunch({ company: "Claude", product: a }, { company: c, product: b }, C);
  it("matches the same launch across sources", () => {
    expect(same("Claude Opus 5.6 and Claude Sonnet 5.6", "Sonnet and Opus")).toBe(true);
    expect(same("Claude Opus 5.6", "Opus 5.6")).toBe(true);
    expect(same("Claude Opus 5.6", "Claude Opus 5.7")).toBe(false);
    expect(same("Opus 5.6", "Opus 5.6", "OpenAI")).toBe(false);
    expect(launchKey("Claude", "Claude Opus 5.6", C)).toBe(launchKey("Claude", "Opus 5.6", C));
  });
  it("ranks models, then products, official first", () => {
    const x = (kind: string, official: boolean, publishedAt = "a") => ({ kind, official, publishedAt });
    expect(rankLaunches([x("feature", true), x("product", false), x("model", false), x("model", true)]).map((r) => `${r.kind}${r.official}`)).toEqual(["modeltrue", "modelfalse", "productfalse", "featuretrue"]);
  });
});

describe("slot", () => {
  const at = (iso: string) => launchSlot(new Date(iso), LAUNCHES, fixedTimes())?.toISOString() ?? null;
  it("covers the carousel, Story, reel and Friday recap times", () => {
    expect(fixedTimes()).toMatchObject({ daily: ["06:21", "12:00", "20:42"], weekly: [{ weekday: "Fri", time: "10:41" }] });
  });
  it("GMT: from 09:00, clear of every other post by an hour, 30 min after detection", () => {
    expect(at("2026-12-22T08:00:00Z")).toBe("2026-12-22T09:00:00.000Z");
    expect(at("2026-12-22T10:00:00Z")).toBe("2026-12-22T10:30:00.000Z");
    expect(at("2026-12-22T10:40:00Z")).toBe("2026-12-22T13:00:00.000Z");
    expect(at("2026-12-22T19:00:00Z")).toBe("2026-12-22T19:30:00.000Z");
    expect(at("2026-12-22T19:20:00Z")).toBeNull(); // 19:42–21:42 belongs to the reel
    expect(at("2026-12-25T09:20:00Z")).toBe("2026-12-25T13:00:00.000Z"); // Friday: the recap too
  });
  it("BST: the same UK times", () => {
    expect(at("2026-07-14T07:00:00Z")).toBe("2026-07-14T08:00:00.000Z");
    expect(at("2026-07-14T09:40:00Z")).toBe("2026-07-14T12:00:00.000Z");
  });
  it("never breaks the hour gap or the window, whatever the time", () => {
    for (let m = 0; m < 7 * 1440; m += 10) {
      const s = launchSlot(new Date(Date.UTC(2026, 11, 21, 0, m)), LAUNCHES, fixedTimes());
      if (!s) continue;
      const min = s.getUTCHours() * 60 + s.getUTCMinutes();
      expect(min).toBeGreaterThanOrEqual(540);
      expect(min).toBeLessThanOrEqual(1290);
      for (const b of [381, 720, 1242, ...(s.getUTCDay() === 5 ? [641] : [])]) expect(Math.abs(min - b)).toBeGreaterThanOrEqual(60);
    }
  });
});

describe("facts only from the source", () => {
  const text = articleText(fx("changelog-page.html"));
  const q = "Opus 9 can work for 12 hours with little steering on complex jobs";
  const l = { company: LAUNCHES.companies[0], product: "Claude Opus 9 and Claude Sonnet 9", title: "Claude Opus 9 and Claude Sonnet 9", text, official: true };
  const ai = {
    what: { text: "Two new Claude models that improve on earlier ones", quote: "they improve on earlier models" },
    features: [
      { text: "Opus 9 works for 12 hours with little steering", quote: q },
      { text: "Sonnet 9 is twice as fast as before", quote: "Sonnet 9 answers twice as fast as the model it replaces" },
      { text: "Scores 98% on every benchmark", quote: q },
      { text: "Works inside Photoshop", quote: q },
    ],
    how: [{ text: "Use both in the Claude apps on paid plans", quote: "You can use both in the Claude apps and Claude Code on paid plans" }],
  };

  it("checks each line's quote, numbers and names", () => {
    expect(quoted("Opus 9 can work for 12 hours", text)).toBe(true);
    expect(lineErrors("Runs for 12 hours", q, text, 110)).toEqual([]);
    expect(lineErrors("Runs for 24 hours", q, text, 110).join()).toMatch(/number 24/);
    expect(lineErrors("Runs for 1 hour", q, text, 110).join()).toMatch(/number 1 /);
    expect(lineErrors("Runs for hours", "Opus 9 can run forever and ever", text, 110).join()).toMatch(/quote/);
    expect(lineErrors("The most starred model", q, text, 110).join()).toMatch(/star/);
  });

  it("drops unsupported lines and keeps the rest", async () => {
    const { copy, dropped } = await launchCopy(l, gemini(ai));
    expect(copy).toMatchObject({ source: "ai", product: "Opus 9 and Sonnet 9", how: ["Use both in the Claude apps on paid plans."] });
    expect(copy!.features).toEqual(["Opus 9 works for 12 hours with little steering.", "Sonnet 9 is twice as fast as before."]);
    expect(dropped).toHaveLength(2);
  });

  it("falls back to an official source's own sentences, never a news site's", async () => {
    const own = (await launchCopy(l, gemini("nope"))).copy!;
    expect(own.source).toBe("source-text");
    for (const s of [own.what, ...own.features]) expect(text).toContain(s);
    expect((await launchCopy({ ...l, official: false }, gemini("nope"))).copy).toBeNull();
  });

  it("builds a caption with the source link as the only URL, the CTA and the promo line", async () => {
    const copy = (await launchCopy(l, gemini(ai))).copy!;
    const url = "https://claude.com/changelog/x";
    const o = { url, cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: allowedTags(SOCIAL.hashtags), title: "Claude just launched Opus 9 and Sonnet 9" };
    const cap = launchCaption(copy, { ...o, repos: [{ owner: "a", name: "b" }], hashtags: LAUNCH_HASHTAGS });
    expect(validateLaunchCaption(cap, o)).toEqual([]);
    expect(cap).toContain(`Source: ${url}\n\n${SOCIAL.cta}\n${SOCIAL.promo}\n\n#opensource`);
    expect(validateLaunchCaption(cap.replace("Key features:", "See https://other.example"), o).join()).toMatch(/only URL/);
    expect(validateLaunchCaption(cap.replace(SOCIAL.promo, ""), o).join()).toMatch(/promo/);
  });

  it("doesn't repeat the company name, and renders 5 slides at 1080×1350", async () => {
    expect(shortProduct("Claude Opus 9", "Claude")).toBe("Opus 9");
    expect(shortProduct("GPT-7", "OpenAI")).toBe("GPT-7");
    const copy = { source: "ai" as const, company: "Claude", product: "Opus 9", what: "A model.", features: ["One thing.", "Another thing."], how: [HOW_FALLBACK] };
    const { pngs, altTexts } = await renderLaunch({ copy, at: NOW, sourceLabel: "claude.com", repos: [], handle: "gitrepos.si", price: "£2.99", site: "https://x.y" });
    expect(pngs).toHaveLength(5);
    expect(altTexts[0]).toBe("Cover: Claude just launched Opus 9");
    for (const p of pngs) expect([p.readUInt32BE(16), p.readUInt32BE(20)]).toEqual([1080, 1350]);
  });
});
