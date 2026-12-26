/** Long-form video: mode gate, times, topic rotation, prices, script, captions, YouTube payload, /latest. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import longformJson from "@/config/longform.json";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { LONGFORM, modeGate, parseLongformConfig } from "@/lib/longform/config";
import { chapterMarks, description, insertBody, tags, uploadTag } from "@/lib/longform/meta";
import { findPrice, parseTools, replacedTool, savedPrices, TOOLS, usd, verified, yearlyTotal, type PaidTool } from "@/lib/longform/prices";
import { about, narrationErrors, scriptErrors, scriptWords, speakable, titles, tryCommand, writeScript } from "@/lib/longform/script";
import { claimVideo, getVideo, MAX_ATTEMPTS, pastVideos, publicVideosSince, savePrices, STALE_MS, updateVideo, type PastVideo } from "@/lib/longform/store";
import { teaserCaption } from "@/lib/longform/text";
import { inRenderWindow, teaserSlot, weekFor } from "@/lib/longform/time";
import { cues, scenes, srt, timingErrors, voiceInput } from "@/lib/longform/timeline";
import { recentRepoIds, variantOrder, VARIANTS } from "@/lib/longform/topics";
import { buildLatest } from "@/lib/site-data/latest";
import { themeFit } from "@/lib/social/themes";
import { alternativesFirst } from "../jobs/longform";
import { envValue, withEnvValue, consentUrl, SCOPES } from "../scripts/youtube-auth";
import { AT, evenTimings, facts, fakeAsk, makeScript, price, SUNDAY, variant } from "./longform-fixture";

const DAY = 86_400_000;

describe("config and mode gate", () => {
  it("the committed config is valid and still a dry run", () => {
    expect(parseLongformConfig(longformJson).mode).toBe("dry-run");
  });
  it("rejects unknown modes and videos over YouTube's 15 minutes", () => {
    expect(() => parseLongformConfig({ ...longformJson, mode: "public" })).toThrow(/mode/);
    expect(() => parseLongformConfig({ ...longformJson, minutes: { min: 10, max: 16 } })).toThrow(/minutes/);
  });
  it("only the config can make a run live", () => {
    expect(modeGate("live", "config")).toEqual({ mode: "live", uploads: true, publishes: true });
    expect(modeGate("live", "")).toMatchObject({ mode: "live" });
    expect(modeGate("live", "dry-run")).toEqual({ mode: "dry-run", uploads: false, publishes: false });
    expect(modeGate("dry-run", "private")).toEqual({ mode: "private", uploads: true, publishes: false });
    expect(() => modeGate("dry-run", "live")).toThrow(/only set in config/);
  });
  it("the workflow offers no live choice and keeps only text", () => {
    const y = readFileSync(".github/workflows/longform.yml", "utf8");
    expect(y).toContain("options: [config, dry-run, private]");
    expect(y.slice(y.indexOf("upload-artifact"))).not.toMatch(/\.(mp4|jpg|png|wav)\b/);
    expect(y).toMatch(/concurrency:\n {2}group: longform\n/);
    // The steps that open other people's pages, run the voice or ffmpeg get no secret.
    for (const name of ["Read pricing pages", "Voiceover", "Render", "Test the render"]) {
      const step = y.slice(y.indexOf(`- name: ${name}`)).split("\n      - ")[0];
      expect(step).not.toContain("secrets.");
    }
  });
});

describe("times", () => {
  it("Sunday 17:00 UK in winter and in summer", () => {
    expect(weekFor(new Date("2027-01-02T10:00:00Z"), LONGFORM)).toEqual({ sunday: "2027-01-03", publishAt: new Date("2027-01-03T17:00:00Z"), id: "longform-2027-01-03" });
    expect(weekFor(new Date("2027-07-03T10:00:00Z"), LONGFORM).publishAt.toISOString()).toBe("2027-07-04T16:00:00.000Z");
  });
  it("the Saturday before the clocks change already means the new time", () => {
    expect(weekFor(new Date("2027-03-27T10:00:00Z"), LONGFORM).publishAt.toISOString()).toBe("2027-03-28T16:00:00.000Z");
    expect(weekFor(new Date("2027-10-30T10:00:00Z"), LONGFORM).publishAt.toISOString()).toBe("2027-10-31T17:00:00.000Z");
  });
  it("after Sunday's publish time it is next week", () => {
    expect(weekFor(new Date("2027-01-03T16:59:00Z"), LONGFORM).sunday).toBe("2027-01-03");
    expect(weekFor(new Date("2027-01-03T17:00:00Z"), LONGFORM).sunday).toBe("2027-01-10");
  });
  it("renders from Saturday 10:00 to Sunday 14:00 UK", () => {
    const at = (iso: string) => inRenderWindow(new Date(iso));
    expect([at("2027-01-02T09:59:00Z"), at("2027-01-02T10:00:00Z"), at("2027-01-03T13:59:00Z"), at("2027-01-03T14:00:00Z")]).toEqual([false, true, true, false]);
    expect(at("2027-07-03T09:05:00Z")).toBe(true); // 10:05 BST
  });
  it("the teaser goes out at 17:30, later next to another post, never after 19:00", () => {
    const now = new Date("2027-01-03T17:05:00Z");
    const t = (hm: string) => Date.parse(`2027-01-03T${hm}:00Z`);
    expect(teaserSlot(now, SUNDAY, LONGFORM, [])?.getTime()).toBe(t("17:30"));
    expect(teaserSlot(now, SUNDAY, LONGFORM, [t("17:45")])?.getTime()).toBe(t("18:15"));
    expect(teaserSlot(now, SUNDAY, LONGFORM, [t("17:00")])?.getTime()).toBe(t("17:30"));
    expect(teaserSlot(new Date(t("18:02")), SUNDAY, LONGFORM, [])?.getTime()).toBe(t("18:10"));
    expect(teaserSlot(now, SUNDAY, LONGFORM, [t("17:40"), t("18:20"), t("19:00")])).toBeNull();
    expect(teaserSlot(new Date(t("18:58")), SUNDAY, LONGFORM, [])).toBeNull();
  });
});

describe("topic rotation", () => {
  const past = (...ids: string[]): PastVideo[] => ids.map((id, i) => ({ family: variant(id).family, variant: id, at: new Date(AT.getTime() - (i + 1) * 7 * DAY), repoIds: [i] }));
  it("starts with the first family and never repeats last week's", () => {
    expect(variantOrder([])[0].family).toBe("alternatives");
    for (const v of VARIANTS) expect(variantOrder(past(v.id)).some((x) => x.family === v.family)).toBe(false);
  });
  it("over many weeks every family gets its turn", () => {
    const seen: PastVideo[] = [];
    for (let i = 0; i < 12; i++) {
      const v = variantOrder(seen)[0];
      seen.unshift({ family: v.family, variant: v.id, at: AT, repoIds: [] });
    }
    const fam = seen.map((p) => p.family).reverse();
    expect(fam.slice(0, 5)).toEqual(["alternatives", "best", "trending", "theme", "alternatives"]);
    expect(fam.every((f, i) => i === 0 || f !== fam[i - 1])).toBe(true);
    expect(seen.filter((p) => p.family === "best").map((p) => p.variant).sort()).toEqual(["best-agents", "best-dev-tools", "best-self-hosted"]);
  });
  it("repos that name the app they replace fit the alternatives video", () => {
    const fit = (name: string, description: string, topics: string[] = []) => themeFit(variant("alternatives").theme!, { owner: "o", name, description, summary: null, topics, stars: 5000, createdAt: "2024-01-01T00:00:00Z" }, AT);
    expect(fit("nocodb", "A Free & Self-hostable Airtable Alternative")).toBe(2);
    expect(fit("plane", "Open-source Jira, Linear, Monday, and ClickUp alternative.", ["jira-alternative"])).toBeGreaterThan(0);
    expect(fit("affine", "A next-gen knowledge base", ["notion-alternative"])).toBe(1);
    expect(fit("sync", "Copies your Notion pages to Markdown", ["notion"])).toBe(0);
  });
  it("no launch or news topic exists", () => expect(VARIANTS.some((v) => /launch|news/i.test(`${v.id} ${v.subject}`))).toBe(false));
  it("no repo again within 60 days", () => {
    const at = new Date("2027-03-07T17:00:00Z");
    const p = (days: number, id: number): PastVideo => ({ family: "best", variant: "best-agents", at: new Date(at.getTime() - days * DAY), repoIds: [id] });
    expect([...recentRepoIds([p(7, 1), p(56, 2), p(63, 3)], at, LONGFORM.repeatDays)]).toEqual([1, 2]);
  });
  it("paid-app alternatives come first, each app once", () => {
    const r = (i: number, tool?: string) => facts(i, { replaces: tool ? { tool, quote: "" } : null });
    expect(alternativesFirst([r(1), r(2, "Notion"), r(3, "Notion"), r(4, "Slack")]).map((x) => x.id)).toEqual([2, 4, 1, 3]);
  });
});

describe("prices", () => {
  const tool: PaidTool = { name: "Acme", plan: "Pro", usdMonth: [5, 30], shows: null, url: "https://acme.com/pricing", host: "acme.com", aliases: [] };
  const page = (text: string, over = {}) => ({ tool: "Acme", url: "https://www.acme.com/pricing", status: 200, text, fetchedAt: AT.toISOString(), ...over });
  const found = (text: string, over: Partial<PaidTool> = {}) => {
    const r = findPrice({ ...tool, ...over }, page(text));
    return "price" in r ? r.price : r.reason;
  };
  it("reads one clear dollar price a month, with the page's own words", () => {
    expect(found("Free $0 Pro For small teams $12.50 per user / month Get started Business $30 per user / month")).toMatchObject({ usdMonth: 12.5, quote: "Pro For small teams $12.50 per user / month", url: "https://www.acme.com/pricing" });
    expect(found("Pro $10 /mo billed annually")).toMatchObject({ usdMonth: 10, billed: "annual" });
    expect(found("Pro Starting from $19.99 /month")).toMatchObject({ usdMonth: 19.99, startsAt: true });
  });
  it.each([
    ["Pro £8 per month", "not in US dollars"],
    ["Pro €8 per month", "not in US dollars"],
    ["Pro A$15 per month", "not US dollars"],
    ["Pro $15 CAD per month", "not US dollars"],
    ["Pro $120 per year", "not a price per month"],
    ["Pro $1 per month for 3 months, then $20", "promotion"],
    ["Pro 50% OFF $5 per month", "promotion"],
    ["Pro $0 per month", "zero"],
    ["Pro $12 per month ... Pro $15 per month", "different amounts"],
    ["Everything in Pro $12 per month", "not on the page"],
    ["Pro+ $39 per month", "not on the page"],
    ["Contact sales", "not on the page"],
    ["Pro $4 per month", "outside the expected $5–$30"],
    ["Pro $31 per month", "outside the expected $5–$30"],
    ["Pro and Enterprise $20 per month", "Enterprise, an add-on or usage"],
    ["Pro HIPAA compliance $20 per month", "Enterprise, an add-on or usage"],
    ["Pro Priority Projects Add-On $20 / month", "Enterprise, an add-on or usage"],
    ["Pro $20 per month add-on", "Enterprise, an add-on or usage"],
    ["Pro Contact sales $20 per month", "Enterprise, an add-on or usage"],
    ["Pro overage $20 per month", "Enterprise, an add-on or usage"],
    ["Pro $20 / project / month", "Enterprise, an add-on or usage"],
    ["Pro $20 per 1,000 requests per month", "Enterprise, an add-on or usage"],
  ])("leaves out: %s", (text, reason) => expect(found(text)).toContain(reason));
  it("Vercel: a compliance add-on is never the price of the Pro plan", () => {
    const vercel = TOOLS.find((t) => t.name === "Vercel")!;
    const read = (text: string, t = vercel) => findPrice(t, { tool: "Vercel", url: "https://vercel.com/pricing", status: 200, text, fetchedAt: AT.toISOString() });
    // The page's words on 2026-12-26, which gave "$350 a month" and "Save $4,733/Year".
    const compliance = "Compliance\nBuilt-in support for global security and data protection standards. Security collateral available for Pro and Enterprise plans.\nCompliance\n\nSOC 2 Type 2\n\nPCI DSS\n\nISO 27001\n\nEU-U.S. DPF\n\nHIPAA BAA\n\n—\n\n$350 / month\n\nCustom";
    const card = "Start deploying\nPro\nHoliday Bundle\nPro\n$10\nRegular price\n$25\nfirst month\n\nAll the tokens and infrastructure you need to ship your idea to production.";
    expect(read(compliance)).toEqual({ reason: "the amount is for Enterprise, an add-on or usage, not for the plan" });
    expect(read(`${card}\n${compliance}`)).toHaveProperty("reason");
    // The words alone are enough, whatever the range, and the range alone is enough, whatever the words.
    expect(read(compliance, { ...vercel, usdMonth: [1, 1000] })).toHaveProperty("reason");
    expect(read("Pro SOC 2 Type 2 $350 / month")).toEqual({ reason: "$350 is outside the expected $15–$30 a month" });
    expect(read(`Pro\n$20\n/mo\n${compliance}`)).toMatchObject({ price: { usdMonth: 20, plan: "Pro" } });
    // A script stored by the failed run can't be used again.
    const old = { ...price("Vercel", 350), quote: "Pro and Enterprise plans. Compliance SOC 2 Type 2 PCI DSS ISO 27001 EU-U.S. DPF HIPAA BAA — $350 / month" };
    expect(verified(old, AT)).toBe(false);
    expect(yearlyTotal([price("Notion", 10), price("Slack", 8), old], AT)).toBeNull();
    expect(yearlyTotal([price("Notion", 10), price("Slack", 8), price("Figma", 16), old], AT)).toBe(34 * 12);
  });
  it.each([
    ["Pro $10 USD Per user/month if billed annually ($12.50 billed monthly)", 12.5, "monthly"],
    ["Pro is US $5/month billed yearly (US$60/year), or US$7 billed monthly.", 7, "monthly"],
    ["Pro $17 Per month with annual subscription discount ($200 billed up front). $20 if billed monthly.", 20, "monthly"],
    ["Pro $10 per month billed annually. Compare: Pro $12 per month billed monthly", 12, "monthly"],
    ["Pro $12 per user/month, when paying monthly", 12, "monthly"],
    ["Pro Billed annually Save 20% with annual billing $ 10 / mo per builder", 10, "annual"],
    ["Pro $5 /month 1 channel · $60 billed yearly (save 2 months)", 5, "annual"],
    ["Pro $9 per month (billed annually) Team $19 per month (billed annually)", 9, "annual"],
    ["Pro $10 per month billed annually Business $20 billed monthly", 10, "annual"],
    ["Pro $10 per month Get started", 10, null],
  ])("prefers the monthly-billed price, and says when it is billed annually: %s", (text, usdMonth, billed) => {
    expect(found(text)).toMatchObject({ usdMonth, billed });
  });
  it("a page with a monthly/yearly switch: the config says which one it shows", () => {
    expect(found("Pay monthly Pay yearly Pro $10 per seat / month", { shows: "annual" })).toMatchObject({ billed: "annual" });
    expect(found("Pro $10 per month billed monthly", { shows: "annual" })).toMatchObject({ billed: "monthly" });
    expect(verified(price("Notion", 10, { billed: null }), AT)).toBe(false);
  });
  it("leaves out error pages and other sites", () => {
    expect(findPrice(tool, page("Pro $12 per month", { status: 403 }))).toEqual({ reason: "the page answered HTTP 403" });
    expect(findPrice(tool, page("Pro $12 per month", { url: "https://acme.com.evil.example/" }))).toEqual({ reason: "it redirected away from acme.com" });
  });
  it("a price is only stated while it is recent and its quote backs it", () => {
    expect(verified(price("Notion", 12), AT)).toBe(true);
    expect(verified(price("Notion", 12, { usdMonth: 13 }), AT)).toBe(false);
    expect(verified(price("Notion", 16), AT)).toBe(false);
    expect(verified(price("Notion", 12, { plan: "Business", quote: "Business $12 per month" }), AT)).toBe(false);
    expect(verified(price("Notion", 12, { quote: "Notion $12 per month" }), AT)).toBe(false);
    expect(verified(price("Unlisted", 12), AT)).toBe(false);
    expect(verified(price("Notion", 12), new Date(AT.getTime() + 8 * DAY))).toBe(false);
  });
  it("no total with fewer than 3 verified prices, and each app counts once", () => {
    expect(yearlyTotal([price("Notion", 10), price("Slack", 10)], AT)).toBeNull();
    expect(yearlyTotal([price("Notion", 10), price("Slack", 10), price("Slack", 10)], AT)).toBeNull();
    expect(yearlyTotal([price("Notion", 10), price("Slack", 10), price("Trello", 5, { usdMonth: 99 })], AT)).toBeNull();
    expect(yearlyTotal([price("Notion", 10), price("Slack", 8.99), price("Trello", 5)], AT)).toBe(287);
  });
  it("pairs a repo with a paid app only in the repo's own words", () => {
    expect(replacedTool(["An open-source alternative to Notion"])?.tool.name).toBe("Notion");
    expect(replacedTool([null, "The best self-hosted Slack alternative. Fast."])?.tool.name).toBe("Slack");
    expect(replacedTool(["Open source Airtable, Notion and Trello alternative"])?.tool.name).toBe("Notion");
    expect(replacedTool(["🔥 Open-source Jira, Linear, Monday, and ClickUp alternative. Plane is modern."])?.tool.name).toBe("Jira");
    expect(replacedTool(["Works with Notion, has a modern editor and is an alternative"])).toBeNull();
    expect(replacedTool(["Sync your Notion pages to Markdown"])).toBeNull();
    expect(replacedTool(["An alternative way to make things"])).toBeNull();
  });
  it("one repo per app gets the price", () => {
    const r = (i: number) => facts(i, { replaces: { tool: "Notion", quote: "" } });
    expect(savedPrices([r(1), r(2)], new Map([["Notion", price("Notion", 10)]])).map((x) => x.price?.usdMonth ?? null)).toEqual([10, null]);
  });
  it("the tool list has official https pages, exact plans and price ranges", () => {
    expect(TOOLS.length).toBeGreaterThan(20);
    expect(JSON.stringify(TOOLS)).not.toMatch(/\$\d/);
    expect(TOOLS.filter((t) => ["Vercel", "Notion", "Figma", "Jira", "Loom", "Retool"].includes(t.name)).map((t) => `${t.name} ${t.plan}`).sort()).toEqual(["Figma Professional", "Jira Standard", "Loom Business", "Notion Plus", "Retool Team", "Vercel Pro"]);
    const x = { name: "X", plan: "Pro", url: "https://x.com/pricing", host: "x.com" };
    expect(() => parseTools({ tools: [x] })).toThrow(/needs usdMonth/);
    expect(() => parseTools({ tools: [{ ...x, usdMonth: [20, 10] }] })).toThrow(/needs usdMonth/);
    expect(() => parseTools({ tools: [{ name: "X", plan: "Pro", url: "https://blog.example/x", host: "x.com" }] })).toThrow(/on its host/);
  });
});

describe("script", () => {
  it("has 1,500-1,800 words, a chapter per repo, recap and call to action", async () => {
    const s = await makeScript();
    expect(s.words).toBeGreaterThanOrEqual(1500);
    expect(s.words).toBeLessThanOrEqual(1800);
    expect(s.words).toBe(scriptWords(s));
    expect(s.segments.map((x) => x.kind)).toEqual(["intro", ...Array(7).fill("chapter"), "recap", "cta"]);
    const cta = s.segments.at(-1)!.lines.map((l) => l.text).join(" ");
    expect(cta).toContain("gitrepos.dpdns.org");
    expect(cta).toContain("promote");
  });
  it("is cut when Gemini writes too much, and fails when too little can be backed", async () => {
    expect((await makeScript("best-agents", undefined, 5)).words).toBeLessThanOrEqual(1800);
    await expect(writeScript({ variant: variant("best-agents"), repos: [facts(1), facts(2)], sunday: SUNDAY, now: AT }, LONGFORM, fakeAsk())).rejects.toThrow(/only 2 repos/);
    await expect(writeScript({ variant: variant("best-agents"), repos: Array.from({ length: 7 }, (_, i) => facts(i + 1)), sunday: SUNDAY, now: AT }, LONGFORM, async () => "sorry")).rejects.toThrow(/only 0 repos/);
  });
  it("drops lines the README doesn't back", () => {
    const src = "README: Acme syncs your files between 3 devices without any account at all.";
    const q = "syncs your files between 3 devices without any account";
    expect(narrationErrors("It keeps your files the same on 3 devices.", q, src)).toEqual([]);
    expect(narrationErrors("It keeps your files the same on 5 devices.", q, src)[0]).toContain("number 5");
    expect(narrationErrors("It works with Dropbox too.", q, src)[0]).toContain("Dropbox");
    expect(narrationErrors("It is fast.", "the fastest sync tool ever made by people", src)[0]).toContain("quote is not in the source");
    expect(narrationErrors("It keeps your files the same on your devices.eks.", q, src)[0]).toContain("is not a word");
    expect(narrationErrors("Large teams can look into our own plan.", q, src)).toContain("speaks as the project");
    expect(narrationErrors("Run it with --watch to sync your files.", q, src)).toContain("contains code");
  });
  it("leaves out contributing and community lines", async () => {
    const line = "You can join the Discord server and contribute to the project whenever you like.";
    const base = fakeAsk();
    const s = await writeScript({ variant: variant("best-agents"), repos: Array.from({ length: 7 }, (_, i) => facts(i + 1)), sunday: SUNDAY, now: AT }, LONGFORM, async (sys, prompt) => {
      const j = JSON.parse((await base(sys, prompt))!);
      return JSON.stringify({ ...j, how: [{ text: line, quote: j.how[0].quote }, ...j.how] });
    });
    expect(JSON.stringify(s.segments)).not.toContain("Discord");
  });
  it("prices: spoken, totalled in the title only with 3, and never another amount", async () => {
    const tools = ["Notion", "Slack", "Figma"];
    const repos = (n: number, over = {}) => Array.from({ length: 7 }, (_, i) => facts(i + 1, i < n ? { replaces: { tool: tools[i], quote: "" }, price: price(tools[i], 12, over) } : {}));
    const three = await makeScript("alternatives", repos(3));
    expect(three.total).toBe(432);
    expect(three.title).toContain("$432");
    expect(three.segments[1].lines.map((l) => l.text).join(" ")).toContain("Notion's Plus plan costs $12 a month for one person. That's $144 a year.");
    const annual = await makeScript("alternatives", repos(3, { billed: "annual" }));
    expect(annual.segments[1].lines.map((l) => l.text).join(" ")).toContain("Notion's Plus plan costs $12 a month for one person, billed annually. That's $144 a year.");
    expect(description(annual, evenTimings(annual.segments.flatMap((x) => x.lines).length, 9))).toContain("Notion Plus: $12 a month billed annually, $144 a year.");
    const two = await makeScript("alternatives", repos(2));
    expect(two.total).toBeNull();
    expect(`${two.title} ${two.headline} ${two.thumb.big} ${two.teaser[0].text}`).not.toContain("$");
    expect(scriptErrors({ ...three, title: "Save $999" }, LONGFORM, AT)[0]).toContain("$999 is not a verified price");
    expect(scriptErrors(three, LONGFORM, new Date(AT.getTime() + 9 * DAY)).join()).toContain("no longer verified");
  });
  it("a hacking video says and shows the exact disclaimer everywhere", async () => {
    const v = VARIANTS.find((x) => x.theme?.disclaimer)!;
    const s = await makeScript(v.id);
    expect(s.disclaimer).toBe("For educational purposes only. Only test systems you own or have permission to test.");
    expect(s.segments[0].lines.some((l) => l.text === s.disclaimer)).toBe(true);
    const t = evenTimings(s.segments.flatMap((x) => x.lines).length, 9);
    expect(description(s, t)).toContain(s.disclaimer!);
    expect(scenes(s, t, s.repos.map(() => 1))[0].card).toEqual({ kind: "title", disclaimer: true });
    for (const c of ["instagram", "tiktok"] as const) expect(teaserCaption(s, c, "x")).toContain(s.disclaimer!);
  });
  it("titles fit YouTube for every topic and count", () => {
    for (const v of VARIANTS) for (const n of [6, 7, 8]) for (let seed = 0; seed < 8; seed++) for (const total of [null, 12_345]) {
      const t = titles(v, n, v.family === "alternatives" ? total : null, seed);
      expect(t.title.length, t.title).toBeLessThanOrEqual(100);
      expect(t.title).toMatch(new RegExp(`\\b${n}\\b`));
      expect(t.title).not.toMatch(/\[\[|\b5\b/);
    }
  });
  it("takes a plain install command from the README, never a script piped to a shell", () => {
    expect(tryCommand("```bash\ncurl -fsSL https://x.sh | sh\n```\n```sh\n$ npx acme init # start\n```")).toBe("npx acme init");
    expect(tryCommand("```\nsudo docker run acme\ndocker run acme && rm x\ndocker run <image>\n```")).toBeNull();
  });
  it("rounds stars down and writes text the way it is said", () => {
    expect([about(12_389), about(987), about(1_999_999)]).toEqual(["about 12,300", "987", "about 1,990,000"]);
    expect(speakable("Notion costs $8.50 a month, $1,020 a year. Try the CLI for Node.js at gitrepos.dpdns.org.", LONGFORM.pronounce)).toBe("Notion costs 8 dollars 50 a month, 1020 dollars a year. Try the C L I for Node J S at git repos dot D P D N S dot org.");
  });
});

describe("timeline", () => {
  it("voice input covers every line; a wrong length is refused", async () => {
    const s = await makeScript();
    const [video, teaser] = voiceInput(s, LONGFORM).tracks;
    expect(video).toMatchObject({ min: 600, max: 720 });
    expect(teaser).toMatchObject({ min: 30, max: 45 });
    expect(video.lines).toHaveLength(s.segments.flatMap((x) => x.lines).length);
    expect(timingErrors(evenTimings(video.lines.length, 660 / video.lines.length), video)).toEqual([]);
    expect(timingErrors(evenTimings(video.lines.length, 5), video).join()).toContain("allowed");
  });
  it("scenes follow each other without a gap from the first frame to the last", async () => {
    const s = await makeScript();
    const t = evenTimings(s.segments.flatMap((x) => x.lines).length, 8.37);
    const list = scenes(s, t, s.repos.map((_, i) => i % 3));
    expect(list[0].from).toBe(0);
    expect(list.at(-1)!.to).toBe(Math.round(t.total * 30));
    expect(list.every((x, i) => x.to > x.from && (i === 0 || x.from === list[i - 1].to))).toBe(true);
    expect(new Set(list.map((x) => x.card.kind))).toEqual(new Set(["title", "list", "chapter", "shot", "command", "stats", "recap", "cta"]));
  });
  it("captions: two lines of 42 characters at most, in order", async () => {
    const s = await makeScript();
    for (const c of s.segments.flatMap((x) => x.lines).flatMap((l) => cues(l.text))) expect(c.split("\n").length <= 2 && c.split("\n").every((l) => l.length <= 42)).toBe(true);
    const out = srt(s, evenTimings(s.segments.flatMap((x) => x.lines).length, 8));
    expect(out.startsWith("1\n00:00:00,000 --> 00:00:0")).toBe(true);
    const starts = [...out.matchAll(/^(\S+) -->/gm)].map((m) => m[1]);
    expect(starts).toEqual([...starts].sort());
  });
});

describe("YouTube payload", () => {
  const publishAt = new Date("2027-01-03T17:00:00Z");
  const payload = async (mode: "private" | "live") => {
    const s = await makeScript();
    const t = evenTimings(s.segments.flatMap((x) => x.lines).length, 9);
    return { s, t, b: insertBody(s, t, { gate: modeGate(mode, ""), publishAt, tag: uploadTag("longform-2027-01-03", mode), categoryId: "28" }) };
  };
  it("live: private with a publish time, Science & Technology, every declaration explicit", async () => {
    const { b } = await payload("live");
    expect(b.status).toEqual({ privacyStatus: "private", publishAt: "2027-01-03T17:00:00.000Z", selfDeclaredMadeForKids: false, containsSyntheticMedia: false, embeddable: true, license: "youtube" });
    expect(b.paidProductPlacementDetails).toEqual({ hasPaidProductPlacement: false });
    expect(b.snippet.categoryId).toBe("28");
    expect(b.snippet.tags[0]).toBe("gitrepos-longform-2027-01-03-live");
  });
  it("private: no publish time at all; dry run: refuses", async () => {
    const { b, s, t } = await payload("private");
    expect(b.status).not.toHaveProperty("publishAt");
    expect(() => insertBody(s, t, { gate: modeGate("dry-run", ""), publishAt, tag: "x", categoryId: "28" })).toThrow(/dry run/);
  });
  it("description: chapters from 0:00, all links, price sources, AI voice, within the limit", async () => {
    const s = await makeScript("alternatives", Array.from({ length: 7 }, (_, i) => facts(i + 1, i === 0 ? { replaces: { tool: "Notion", quote: "" }, price: price("Notion", 10) } : {})));
    const t = evenTimings(s.segments.flatMap((x) => x.lines).length, 9);
    const d = description(s, t);
    expect(d).toContain("Chapters\n0:00 Intro\n");
    for (const r of s.repos) expect(d).toContain(`https://github.com/${r.owner}/${r.name}`);
    expect(d).toContain("https://notion.example/pricing (read 2027-01-02)");
    expect(d).toContain("https://gitrepos.dpdns.org/promote");
    expect(d).toContain("Narrated with an AI voice");
    expect(d).not.toMatch(/[<>]/);
    expect(Buffer.byteLength(d)).toBeLessThan(5000);
    const marks = chapterMarks(s, t);
    expect(marks[0].at).toBe(0);
    expect(marks.every((m, i) => i === 0 || m.at - marks[i - 1].at >= 10)).toBe(true);
  });
  it("tags stay under YouTube's 500 characters", async () => {
    const s = await makeScript();
    const many = { ...s, repos: Array.from({ length: 40 }, (_, i) => ({ ...s.repos[0], name: `a-rather-long-repository-name-${i}` })) };
    expect(tags(many, "own").join(",").length).toBeLessThan(500);
  });
});

describe("teaser captions", () => {
  it("Instagram keeps the LINK line, TikTok gets the links line; both name the YouTube channel", async () => {
    const s = await makeScript();
    const ig = teaserCaption(s, "instagram", "gitrepos_si");
    const tt = teaserCaption(s, "tiktok", "gitrepos_si");
    expect(ig).toContain("Comment LINK for every link.");
    expect(tt).toContain("All links: gitrepos.dpdns.org/latest");
    expect(tt).not.toMatch(/comment LINK/i);
    for (const c of [ig, tt]) {
      expect(c).toContain("YouTube: @gitrepos_si");
      expect(c.length).toBeLessThanOrEqual(2200);
      expect(c).not.toMatch(/shorts/i);
    }
  });
});

describe("journal", () => {
  const key = { id: "longform-2027-01-03", mode: "live" as const, week: SUNDAY, publishAt: new Date("2027-01-03T17:00:00Z") };
  const open = async () => {
    const db = sqliteDb();
    applyMigrations(db);
    return db;
  };
  const later = (ms: number) => new Date(AT.getTime() + ms);
  it("one run per week and mode; other modes don't block it", async () => {
    const db = await open();
    expect(await claimVideo(db, key, AT)).toMatchObject({ status: "WORKING", attempts: 1 });
    expect(await claimVideo(db, key, later(60_000))).toBeNull();
    expect(await claimVideo(db, { ...key, mode: "dry-run" }, AT)).not.toBeNull();
  });
  it("retries failed and crashed runs, up to the limit, and keeps the script", async () => {
    const db = await open();
    await claimVideo(db, key, AT);
    await updateVideo(db, key, { status: "FAILED", script: "{}", family: "best" }, AT);
    expect(await claimVideo(db, key, later(1000))).toMatchObject({ attempts: 2, script: "{}" });
    expect(await claimVideo(db, key, later(STALE_MS))).toBeNull();
    expect(await claimVideo(db, key, later(STALE_MS + 2000))).toMatchObject({ attempts: 3 });
    for (let i = 4; i <= MAX_ATTEMPTS + 1; i++) {
      await updateVideo(db, key, { status: "FAILED" }, AT);
      expect(!!(await claimVideo(db, key, later(i)))).toBe(i <= MAX_ATTEMPTS);
    }
  });
  it.each(["IN_FLIGHT", "CHECK", "UPLOADED", "PUBLIC", "ERROR"] as const)("%s is never rendered or uploaded again, not even by hand", async (status) => {
    const db = await open();
    await claimVideo(db, key, AT);
    await updateVideo(db, key, { status }, AT);
    expect(await claimVideo(db, key, later(30 * DAY))).toBeNull();
    expect(await claimVideo(db, key, later(30 * DAY), true)).toBeNull();
  });
  it("a dry run can be repeated by hand and starts over", async () => {
    const db = await open();
    const dry = { ...key, mode: "dry-run" as const };
    await claimVideo(db, dry, AT);
    await updateVideo(db, dry, { status: "RENDERED", script: "{}", variant: "best-agents", family: "best" }, AT);
    expect(await claimVideo(db, dry, later(1))).toBeNull();
    expect(await claimVideo(db, dry, later(1), true)).toMatchObject({ status: "WORKING", script: null, variant: null });
  });
  it("history counts finished videos of the same mode only", async () => {
    const db = await open();
    for (const [id, mode, status] of [["a", "live", "PUBLIC"], ["b", "live", "FAILED"], ["c", "private", "UPLOADED"]] as const) {
      await claimVideo(db, { ...key, id, mode }, AT);
      await updateVideo(db, { id, mode }, { status, family: "best", variant: "best-agents", repos: '[{"id":7,"fullName":"a/b"}]' }, AT);
    }
    expect((await pastVideos(db, "live", "x")).map((p) => p.repoIds)).toEqual([[7]]);
  });
  it("prices are stored with quote, URL and date", async () => {
    const db = await open();
    await savePrices(db, [price("Notion", 10)]);
    expect(await db.first("SELECT tool, day, usd_month, url, quote FROM longform_prices")).toEqual({ tool: "Notion", day: "2027-01-02", usd_month: 10, url: "https://notion.example/pricing", quote: "Plus $10 per month" });
  });
  it("/latest shows a video only once it is live and public", async () => {
    const db = await open();
    await claimVideo(db, key, AT);
    await updateVideo(db, key, { status: "UPLOADED", youtube_id: "abcdefghijk", title: "Seven tools", repos: '[{"id":7,"fullName":"a/b"}]' }, AT);
    expect(await publicVideosSince(db, new Date(0))).toEqual([]);
    await updateVideo(db, key, { status: "PUBLIC" }, AT);
    const videos = await publicVideosSince(db, new Date(0));
    const [p] = buildLatest([], { now: new Date("2027-01-04T00:00:00Z"), hidden: { ids: new Set(), names: new Set() } as never, info: new Map(), onSite: () => false, videos });
    expect(p).toMatchObject({ id: key.id, kind: "video", title: "Seven tools", source: { url: "https://www.youtube.com/watch?v=abcdefghijk", label: "YouTube" }, repos: [{ owner: "a", name: "b" }] });
    expect(await getVideo(db, key.id, "live")).toMatchObject({ status: "PUBLIC" });
  });
});

describe("youtube:auth", () => {
  const file = "# keys\nYOUTUBE_CLIENT_ID=abc\nYOUTUBE_REFRESH_TOKEN=\nGEMINI_API_KEY=\"x y\"\n";
  it("changes one line of .env.local and nothing else", () => {
    expect(envValue(file, "YOUTUBE_REFRESH_TOKEN")).toBe("");
    expect(envValue(file, "GEMINI_API_KEY")).toBe("x y");
    expect(withEnvValue(file, "YOUTUBE_REFRESH_TOKEN", "1//a$&b")).toBe(file.replace("TOKEN=\n", () => "TOKEN=1//a$&b\n"));
    expect(withEnvValue("A=1", "B", "2")).toBe("A=1\nB=2\n");
    expect(() => withEnvValue("", "B", "a\nC=3")).toThrow();
  });
  it("asks for exactly the two agreed permissions, with PKCE and a state", () => {
    const u = new URL(consentUrl({ clientId: "id", redirect: "http://127.0.0.1:1", state: "s", challenge: "c" }));
    expect(u.searchParams.get("scope")!.split(" ")).toEqual(SCOPES);
    expect(SCOPES.map((s) => s.split("/").pop())).toEqual(["youtube.upload", "youtube.readonly"]);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ access_type: "offline", code_challenge_method: "S256", state: "s" });
  });
});

it("usd", () => expect([usd(9), usd(9.5), usd(1234)]).toEqual(["$9", "$9.50", "$1,234"]));
