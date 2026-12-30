/**
 * Carousel content rules (brand/content-guide.md): repo counts, cover headlines, captions,
 * hashtags, selection and the UK schedule. Pure functions only; rendering and the job are in
 * social-render.test.ts and social-job.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { allowedTags, buildCaption, contentFilterHit, pickHashtags, STAR_WORDS, validateCaption, validateSlideCopy, WEEKLY_HEADLINE } from "@/lib/social/caption";
import { SOCIAL, validateSocialConfig } from "@/lib/social/config";
import { generateCopy, hasUsableSummary, moneyAngleAllowed, MONEY_ANGLE, plainHeadline, rotateAngle, SAFE_ANGLES, templateCopy } from "@/lib/social/copy";
import { slotFromId, slotsBetween, ukDay, ukToUtc, weekStartUk, weeklyEyebrow } from "@/lib/social/schedule";
import { excludedIds, ineligibleReason, pickRepos, type Candidate, type PostedRepo } from "@/lib/social/select";
import type { PostCopy, SocialRepo } from "@/lib/social/types";

const NOW = new Date("2026-12-14T03:00:00Z");

export function repo(id: number, over: Partial<SocialRepo> = {}): SocialRepo {
  return {
    id,
    owner: `owner${id}`,
    name: `tool${id}`,
    description: `A fast command line tool that syncs your notes number ${id} across devices`,
    summary: null,
    summarySource: null,
    language: "TypeScript",
    topics: ["cli"],
    stars: 1200 + id,
    gained: 300,
    spark: [1, 2, 3, 4, 5, 6, 7],
    avatarUrl: null,
    createdAt: "2026-11-01T00:00:00Z",
    ...over,
  };
}

export function cand(id: number, over: Partial<Candidate> = {}): Candidate {
  return { ...repo(id), isArchived: false, isFork: false, isEmpty: false, hidden: false, spamScore: 0, spamFresh: true, ...over };
}

const cfgTags = allowedTags(SOCIAL.hashtags);
const caption = (copy: PostCopy, repos: SocialRepo[]) => buildCaption(copy, pickHashtags(repos, SOCIAL.hashtags), SOCIAL.cta, SOCIAL.promo);

describe("config", () => {
  it("ships a valid config with exactly 5 / 10 repos", () => {
    expect(validateSocialConfig(SOCIAL).errors).toEqual([]);
    expect(SOCIAL.repos).toEqual({ daily: 5, weekly: 10 });
  });

  it("rejects any other repo count and bad channels", () => {
    const errs = (c: unknown) => validateSocialConfig(c).errors.join();
    expect(errs({ ...SOCIAL, repos: { daily: 4, weekly: 10 } })).toMatch(/daily/);
    expect(errs({ ...SOCIAL, repos: { daily: 5, weekly: 3 } })).toMatch(/weekly/);
    expect(errs({ ...SOCIAL, channels: [{ id: "", service: "instagram" }] })).toMatch(/channels/);
    expect(errs({ ...SOCIAL, channels: [{ id: "a", service: "facebook" }] })).toMatch(/channels/);
    expect(errs({ ...SOCIAL, channels: [{ id: "a", service: "instagram" }, { id: "a", service: "tiktok" }] })).toMatch(/unique/);
    expect(errs({ ...SOCIAL, channels: [{ id: "a", service: "instagram" }, { id: "b", service: "tiktok" }] })).toBe("");
  });

  it("needs the themed carousel's weekdays: three carousels a week with the Friday recap", () => {
    const errs = (c: unknown) => validateSocialConfig(c).errors.join();
    expect(SOCIAL.dailyDays).toEqual(["Mon", "Wed"]);
    expect(errs({ ...SOCIAL, dailyDays: [] })).toMatch(/dailyDays/);
    expect(errs({ ...SOCIAL, dailyDays: ["Monday"] })).toMatch(/dailyDays/);
    expect(errs({ ...SOCIAL, dailyDays: ["Mon", "Mon"] })).toMatch(/dailyDays/);
    expect(errs({ ...SOCIAL, dailyDays: undefined })).toMatch(/dailyDays/);
  });
});

describe("cover headline", () => {
  const five = [1, 2, 3, 4, 5].map((i) => repo(i));

  it("every daily angle starts with the number, has no star word and passes validation", () => {
    const n = SOCIAL.repos.daily;
    for (const a of SAFE_ANGLES.daily) {
      const h = a.replace("{n}", String(n));
      expect(plainHeadline(h).split(" ")[0]).toBe(String(n));
      expect(STAR_WORDS.test(h)).toBe(false);
      const copy: PostCopy = { ...templateCopy(five, "daily", "x", NOW), headline: h };
      expect(validateSlideCopy(copy, n, { kind: "daily" })).toEqual([]);
    }
  });

  const ten = [...five, ...[6, 7, 8, 9, 10].map((i) => repo(i))];

  it("the Friday recap always uses the fixed headline and hook", async () => {
    expect(WEEKLY_HEADLINE).toBe("Trending repos you [[missed]] this week");
    for (const id of ["weekly-2026-12-18", "weekly-2026-12-25"]) {
      const t = templateCopy(ten, "weekly", id, NOW);
      expect(t.headline).toBe(WEEKLY_HEADLINE);
      expect(t.hook).toBe("Trending repos you missed this week");
      expect(validateSlideCopy(t, 10, { kind: "weekly" })).toEqual([]);
    }
    expect(validateSlideCopy({ ...templateCopy(ten, "weekly", "x", NOW), headline: "10 repos you [[missed]] this week" }, 10, { kind: "weekly" }).join()).toMatch(/weekly headline/);
    // Gemini's own headline/hook are replaced; its repo copy is kept.
    const body = JSON.stringify({
      hook: "Big week for agents",
      headline: "10 GitHub repos [[taking off]] this week",
      repos: ten.map((r) => ({ line: `${r.name} does a thing.`, points: ["Runs fast", "Ships a CLI"], paragraph: `${r.name} does a useful thing.` })),
    });
    const fetchImpl = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: body }] } }] }), { status: 200 })) as unknown as typeof fetch;
    const ai = await generateCopy(ten, "weekly", { seed: "weekly-2026-12-18", now: NOW, moneyWords: [], gemini: { apiKey: "k", fetchImpl } });
    expect(ai).toMatchObject({ source: "ai", headline: WEEKLY_HEADLINE, hook: "Trending repos you missed this week" });
    expect(ai.repos[0].line).toBe("tool1 does a thing.");
  });

  it("rejects a headline without the number first, with star words, or with a money claim", () => {
    const base = templateCopy(five, "daily", "daily-2026-12-14-0621", NOW);
    const errs = (headline: string, moneyOk = false) => validateSlideCopy({ ...base, headline }, 5, { moneyOk });
    expect(errs("GitHub repos you [[shouldn't miss]] today").join()).toMatch(/number/);
    expect(errs("4 GitHub repos you [[shouldn't miss]] today").join()).toMatch(/number/);
    for (const w of ["star", "stars", "Starred", "starring"]) expect(errs(`5 repos [[${w}]] today`).join()).toMatch(/star/i);
    expect(errs("5 repos that can [[make you money]]").join()).toMatch(/money/);
    expect(errs("5 repos that can [[make you money]]", true)).toEqual([]);
    expect(errs("5 repos you [[shouldn't miss]] today.").join()).toMatch(/full stop/);
  });

  it("rotates: consecutive daily slots never share an angle, and every angle is used", () => {
    const ids = ["daily-2026-12-14-0621", "daily-2026-12-15-0621", "daily-2026-12-16-0621", "daily-2026-12-17-0621"];
    const angles = ids.map((id) => rotateAngle("daily", id));
    for (let i = 1; i < angles.length; i++) expect(angles[i]).not.toBe(angles[i - 1]);
    expect(new Set(angles).size).toBe(SAFE_ANGLES.daily.length);
  });

  it("the template never uses the money angle", () => {
    const money = five.map((r) => ({ ...r, description: "Earn money from freelancing side projects with invoices" }));
    for (let d = 1; d <= 28; d++) {
      const id = `daily-2026-12-${String(d).padStart(2, "0")}-0621`;
      expect(templateCopy(money, "daily", id, NOW).headline).not.toBe(MONEY_ANGLE.replace("{n}", "5"));
    }
  });

  it("the money angle is allowed only when every repo is about earning", () => {
    const earn = (r: SocialRepo) => ({ ...r, description: "A trading bot for crypto with backtesting" });
    expect(moneyAngleAllowed(five.map(earn), SOCIAL.moneyWords)).toBe(true);
    expect(moneyAngleAllowed([...five.slice(0, 4).map(earn), five[4]], SOCIAL.moneyWords)).toBe(false);
  });
});

describe("Gemini copy never blocks and never breaks the rules", () => {
  const five = [1, 2, 3, 4, 5].map((i) => repo(i));
  const gemini = (body: unknown) => ({
    apiKey: "k",
    fetchImpl: vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] }), { status: 200 })) as unknown as typeof fetch,
  });
  const good = {
    hook: "Five tools for your terminal",
    headline: "5 open-source tools [[trending]] today",
    repos: five.map((r) => ({ line: "Syncs notes across devices from the terminal.", points: ["Works offline", "Single binary"], paragraph: `${r.name} syncs your notes across devices.` })),
  };

  it("uses valid AI copy", async () => {
    const c = await generateCopy(five, "daily", { seed: "daily-2026-12-14-0621", now: NOW, moneyWords: SOCIAL.moneyWords, gemini: gemini(good) });
    expect(c.source).toBe("ai");
    expect(c.headline).toBe(good.headline);
  });

  it("falls back to the template for a star word, a wrong number, a money claim or junk", async () => {
    for (const headline of ["5 repos [[starred]] today", "Top [[repos]] of the day", "4 open-source tools [[trending]] today", "5 repos that can [[make you money]]"]) {
      const c = await generateCopy(five, "daily", { seed: "s", now: NOW, moneyWords: SOCIAL.moneyWords, gemini: gemini({ ...good, headline }) });
      expect(c.source).toBe("template");
    }
    const junk = await generateCopy(five, "daily", { seed: "s", now: NOW, moneyWords: SOCIAL.moneyWords, gemini: gemini("not json") });
    expect(junk.source).toBe("template");
  });

  it("joins line breaks the model puts inside a sentence", async () => {
    const broken = { ...good, repos: good.repos.map((r) => ({ ...r, line: "An open-source AI video editor to edit footage\nor create videos." })) };
    const c = await generateCopy(five, "daily", { seed: "s", now: NOW, moneyWords: SOCIAL.moneyWords, gemini: gemini(broken) });
    expect(c.source).toBe("ai");
    expect(c.repos[0].line).toBe("An open-source AI video editor to edit footage or create videos.");
  });

  it("falls back on a network error or no key", async () => {
    const down = { apiKey: "k", fetchImpl: vi.fn(async () => { throw new Error("socket hang up"); }) as unknown as typeof fetch };
    expect((await generateCopy(five, "daily", { seed: "s", now: NOW, moneyWords: [], gemini: down })).source).toBe("template");
    expect((await generateCopy(five, "daily", { seed: "s", now: NOW, moneyWords: [], gemini: { apiKey: "" } })).source).toBe("template");
  });
});

describe("caption", () => {
  it("template captions pass the guide for 5 and 10 repos", () => {
    for (const n of [5, 10]) {
      const rs = Array.from({ length: n }, (_, i) => repo(i + 1, { description: `A very long description that goes on about features number ${i} `.repeat(6) }));
      const kind = n === 5 ? "daily" : "weekly";
      const text = caption(templateCopy(rs, kind, `${kind}-2026-12-18`, NOW), rs);
      expect(validateCaption(text, { cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: cfgTags, repoNames: rs.map((r) => r.name) })).toEqual([]);
      expect(text.length).toBeLessThanOrEqual(2200);
    }
  });

  it("puts the promo line directly under the CTA, then a blank line and the 5 hashtags", () => {
    const rs = [1, 2, 3, 4, 5].map((i) => repo(i));
    const text = caption(templateCopy(rs, "daily", "daily-2026-12-14-0621", NOW), rs);
    expect(SOCIAL.promo).toBe("Want your repo or product promoted next? DM us now.");
    expect(text).toContain(`\n\nComment LINK for every link.\nWant your repo or product promoted next? DM us now.\n\n#opensource #github `);
    expect(text.split("\n").at(-1)!.split(" ")).toHaveLength(5);
  });

  it("rejects a promo with a URL, hashtag or line break", () => {
    const errs = (promo: unknown) => validateSocialConfig({ ...SOCIAL, promo }).errors.join();
    expect(errs(SOCIAL.promo)).toBe("");
    expect(errs("DM us at https://x.y.")).toMatch(/promo/);
    expect(errs("DM us #now.")).toMatch(/promo/);
    expect(errs("DM us.\nNow.")).toMatch(/promo/);
    expect(errs(undefined)).toMatch(/promo/);
  });

  it("has exactly 5 lowercase approved hashtags, the fixed two first", () => {
    const rs = [repo(1, { language: "Rust", topics: ["llm", "cli"] }), repo(2, { language: "Python" })];
    const tags = pickHashtags(rs, SOCIAL.hashtags);
    expect(tags).toHaveLength(5);
    expect(tags.slice(0, 2)).toEqual(["#opensource", "#github"]);
    for (const t of tags) {
      expect(t).toBe(t.toLowerCase());
      expect(cfgTags.has(t.slice(1))).toBe(true);
    }
    expect(new Set(tags).size).toBe(5);
  });

  it("flags emojis, URLs, a missing CTA, unknown hashtags and a missing repo", () => {
    const rs = [repo(1)];
    const ok = caption(templateCopy(rs, "daily", "s", NOW), rs);
    const v = (t: string) => validateCaption(t, { cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: cfgTags, repoNames: ["tool1"] });
    expect(v(ok)).toEqual([]);
    expect(v(ok.replace("tool1", "tool1 🚀")).join()).toMatch(/emoji/i);
    expect(v(ok.replace("tool1", "tool1 https://x.y")).join()).toMatch(/url/i);
    expect(v(ok.replace(SOCIAL.cta, "")).join()).toMatch(/CTA/i);
    expect(v(ok.replace(`\n${SOCIAL.promo}`, "")).join()).toMatch(/under the CTA/);
    expect(v(ok.replace(SOCIAL.promo, "Want a feature? DM us.")).join()).toMatch(/under the CTA/);
    expect(v(ok.replace(SOCIAL.promo, `${SOCIAL.promo}\nExtra line.`)).join()).toMatch(/under the CTA/);
    expect(v(ok.replace("#github", "#crypto")).join()).toMatch(/hashtag/i);
    expect(validateCaption(ok, { cta: SOCIAL.cta, promo: SOCIAL.promo, allowedTags: cfgTags, repoNames: ["other"] }).join()).toMatch(/other/);
  });
});

describe("selection", () => {
  const F = SOCIAL.contentFilter;

  it("needs a fresh spam verdict below 4 unless allowed by hand", () => {
    expect(ineligibleReason(cand(1, { spamScore: null, spamFresh: false }), F)).toMatch(/fresh/);
    expect(ineligibleReason(cand(1, { spamScore: 1, spamFresh: false }), F)).toMatch(/fresh/);
    expect(ineligibleReason(cand(1, { spamScore: 4 }), F)).toMatch(/review/);
    expect(ineligibleReason(cand(1, { spamScore: 3 }), F)).toBeNull();
    expect(ineligibleReason(cand(1, { spamScore: null, spamFresh: false, allowed: true }), F)).toBeNull();
  });

  it("drops hidden, archived/fork/empty, filtered and summary-less repos", () => {
    expect(ineligibleReason(cand(1, { hidden: true, allowed: true }), F)).toMatch(/hidden/);
    expect(ineligibleReason(cand(1, { isFork: true }), F)).toMatch(/fork/);
    expect(ineligibleReason(cand(1, { name: "lossless-scaling-2026" }), F)).toMatch(/content filter/);
    expect(ineligibleReason(cand(1, { topics: ["hentai"] }), F)).toMatch(/content filter/);
    expect(ineligibleReason(cand(1, { description: "LarpCity main repository" }), F)).toMatch(/summary/);
    expect(ineligibleReason(cand(1, { description: "现代 Windows 任务管理器 带有 进程 管理" }), F)).toMatch(/summary/);
    // A template summary alone isn't usable; an AI one is.
    expect(hasUsableSummary(repo(1, { description: null, summary: "Tool1 is a TypeScript project with 1,200 stars", summarySource: "template" }))).toBe(false);
    expect(hasUsableSummary(repo(1, { description: null, summary: "Syncs your notes across all of your devices", summarySource: "ai" }))).toBe(true);
  });

  it("takes exactly 5 in order, tops up past ineligible ones, and skips when short", () => {
    const cands = [cand(1), cand(2, { spamScore: 5 }), cand(3), cand(4), cand(5, { hidden: true }), cand(6), cand(7), cand(8)];
    const s = pickRepos(cands, { min: 5, max: 5, exclude: new Set([3]), contentFilter: F });
    expect(s.picked.map((c) => c.id)).toEqual([1, 4, 6, 7, 8]);
    expect(s.short).toBe(false);
    expect(s.skipped.map((x) => x.reason)).toEqual([expect.stringMatching(/spam score 5/), "posted recently", expect.stringMatching(/hidden/)]);
    const short = pickRepos(cands.slice(0, 6), { min: 5, max: 5, exclude: new Set(), contentFilter: F });
    expect(short.short).toBe(true);
    expect(short.picked).toEqual([]); // never 3 or 4
  });

  it("the repeat rule: 14 days for dailies, same-day for everything, recap exempt", () => {
    const slotAt = new Date("2026-12-18T20:27:00Z"); // any later slot on the same UK day
    const h = (repoId: number, iso: string, kind: PostedRepo["kind"] = "daily"): PostedRepo => ({ repoId, slotAt: new Date(iso), kind, ukDay: ukDay(new Date(iso)) });
    const history = [
      h(1, "2026-12-05T06:21:00Z"), // 13.6 days before: excluded for dailies
      h(2, "2026-12-03T06:21:00Z"), // 15.6 days: free again
      h(3, "2026-12-18T06:21:00Z"), // same day morning
      h(4, "2026-12-18T10:41:00Z", "weekly"), // same day recap
      h(5, "2026-12-11T10:41:00Z", "weekly"), // last week's recap counts for dailies
    ];
    const daily = excludedIds(history, { at: slotAt, kind: "daily", ukDay: "2026-12-18" }, 14);
    expect([...daily].sort()).toEqual([1, 3, 4, 5]);
    const weekly = excludedIds(history, { at: new Date("2026-12-18T10:41:00Z"), kind: "weekly", ukDay: "2026-12-18" }, 14);
    expect([...weekly].sort()).toEqual([3, 4]);
  });
});

describe("UK schedule (GMT/BST)", () => {
  it("converts UK local times to UTC across both changes", () => {
    expect(ukToUtc(2026, 12, 14, 6, 21).toISOString()).toBe("2026-12-14T06:21:00.000Z"); // GMT
    expect(ukToUtc(2026, 7, 14, 6, 21).toISOString()).toBe("2026-07-14T05:21:00.000Z"); // BST
    expect(ukToUtc(2027, 3, 28, 6, 21).toISOString()).toBe("2027-03-28T05:21:00.000Z"); // first BST morning
    expect(ukToUtc(2026, 10, 25, 6, 21).toISOString()).toBe("2026-10-25T06:21:00.000Z"); // first GMT morning
  });

  it("lists slots with stable ids: themed carousel Mon + Wed, the recap only on Fridays", () => {
    const s = slotsBetween(new Date("2026-12-13T23:00:00Z"), new Date("2026-12-21T00:00:00Z"), SOCIAL);
    expect(s.map((x) => x.id)).toEqual(["daily-2026-12-14-0621", "daily-2026-12-16-0621", "weekly-2026-12-18"]);
    expect(s[2].at.toISOString()).toBe("2026-12-18T10:41:00.000Z");
    const fixture = { daily: ["06:21"], dailyDays: ["Tue" as const], weekly: { weekday: "Fri" as const, time: "10:41" } };
    expect(slotsBetween(new Date("2026-12-13T23:00:00Z"), new Date("2026-12-21T00:00:00Z"), fixture).map((x) => x.id)).toEqual(["daily-2026-12-15-0621", "weekly-2026-12-18"]);
  });

  it("round-trips ids for skip-post and rejects ids that aren't slots", () => {
    expect(slotFromId("daily-2026-07-15-0621", SOCIAL)?.at.toISOString()).toBe("2026-07-15T05:21:00.000Z");
    expect(slotFromId("daily-2026-07-14-0621", SOCIAL)).toBeNull(); // a Tuesday: no themed carousel
    expect(slotFromId("weekly-2026-12-18", SOCIAL)?.kind).toBe("weekly");
    expect(slotFromId("weekly-2026-12-17", SOCIAL)).toBeNull(); // a Thursday
    expect(slotFromId("daily-2026-12-18-0900", SOCIAL)).toBeNull();
    expect(slotFromId("hello", SOCIAL)).toBeNull();
  });

  it("the weekly window starts Saturday 00:00 UK, also across the October change", () => {
    expect(weekStartUk(new Date("2026-12-18T10:41:00Z")).toISOString()).toBe("2026-12-12T00:00:00.000Z");
    expect(weekStartUk(new Date("2026-10-30T10:41:00Z")).toISOString()).toBe("2026-10-23T23:00:00.000Z"); // Sat 24 Oct 00:00 BST
    expect(weeklyEyebrow(new Date("2026-12-18T10:41:00Z"), 10)).toBe("THIS WEEK'S TOP 10 · SAT 12 DEC – FRI 18 DEC");
  });
});

describe("content filter", () => {
  it("matches whole words only", () => {
    expect(contentFilterHit(repo(1, { name: "casino-royale" }), ["casino"])).toBe("casino");
    expect(contentFilterHit(repo(1, { description: "occasional sync" }), ["casino"])).toBeNull();
  });
});
