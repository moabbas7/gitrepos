import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import resultsJson from "@/config/promote-results.json";
import sponsorsJson from "@/config/sponsors.json";
import {
  bookingMessage,
  checkRepo,
  checkSponsorUrl,
  hiddenLoader,
  INSTAGRAM_DM_URL,
  MESSAGES,
  packageLabel,
  PACKAGES,
  parseRepoUrl,
  parseSponsorUrl,
  PAYMENT_NOTE,
} from "@/lib/promote/booking";
import { activeSponsor, BANNER_TEXT_MAX, hasResults, isSponsorActive, SPONSOR_TEXT_MAX, validateResults, validateSponsors, type Sponsor } from "@/lib/promote/config";
import { priceLabel, wasLabel } from "@/lib/promote/currency";
import { hiddenHash } from "@/lib/site-data/hidden";
import { hashName } from "@/lib/site-data/repo-ref";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Deps for checkRepo: a hidden list (by full name) and a fake GitHub API. */
function deps(opts: { hidden?: string[]; hiddenFails?: boolean; api?: (url: string) => Response | Promise<Response> } = {}) {
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(url);
    if (url === "/hidden.json") return opts.hiddenFails ? new Response("nope", { status: 500 }) : json({ h: (opts.hidden ?? []).map(hiddenHash) });
    if (!opts.api) throw new Error("unexpected fetch " + url);
    return opts.api(url);
  };
  return { calls, fetch: fetchFn, loadHidden: hiddenLoader(fetchFn) };
}

const REPO = { full_name: "Acme/Rocket", private: false, size: 120, disabled: false };

describe("repo URL validation", () => {
  it("accepts GitHub repo links and owner/name", () => {
    for (const ok of [
      "acme/rocket",
      " acme/rocket ",
      "https://github.com/acme/rocket",
      "http://github.com/acme/rocket",
      "https://www.github.com/acme/rocket",
      "github.com/acme/rocket",
      "https://github.com/acme/rocket.git",
      "https://github.com/acme/rocket/tree/main/src",
      "https://github.com/acme/rocket?tab=readme",
      "https://github.com/acme/rocket#readme",
      "https://github.com/acme/my.repo_v2-x",
    ]) {
      expect(parseRepoUrl(ok), ok).not.toBeNull();
    }
    expect(parseRepoUrl("https://github.com/Acme/Rocket.git")).toEqual({ owner: "Acme", name: "Rocket" });
  });

  it("rejects anything that isn't a GitHub repository", () => {
    for (const bad of [
      "",
      "acme",
      "https://github.com/acme",
      "https://github.com/acme/",
      "https://gitlab.com/acme/rocket",
      "https://gist.github.com/acme/abc123",
      "https://example.com/acme/rocket",
      "https://github.com/orgs/acme",
      "https://github.com/topics/ai",
      "https://github.com/sponsors/acme",
      "https://github.com/marketplace/actions",
      "acme/..",
      "ac me/rocket",
      "-acme/rocket",
    ]) {
      expect(parseRepoUrl(bad), bad).toBeNull();
    }
  });

  it("sponsor links must be https with a real host", () => {
    expect(parseSponsorUrl("https://example.com")).toBe("https://example.com/");
    expect(parseSponsorUrl(" https://acme.dev/pricing?ref=gitrepos ")).toBe("https://acme.dev/pricing?ref=gitrepos");
    for (const bad of ["", "example.com", "http://example.com", "javascript:alert(1)", "https://localhost", "https://user:pw@example.com", "ftp://example.com"]) {
      expect(parseSponsorUrl(bad), bad).toBeNull();
    }
  });
});

describe("checkRepo", () => {
  it("accepts a real public repo and uses its canonical name", async () => {
    const d = deps({ api: () => json(REPO) });
    expect(await checkRepo("https://github.com/acme/rocket", d)).toEqual({ ok: true, url: "https://github.com/Acme/Rocket", verified: true });
    expect(d.calls).toEqual(["/hidden.json", "https://api.github.com/repos/acme/rocket"]);
  });

  it("refuses an invalid link without any request", async () => {
    const d = deps();
    expect(await checkRepo("https://gitlab.com/a/b", d)).toEqual({ ok: false, reason: MESSAGES.badRepoUrl });
    expect(d.calls).toEqual([]);
  });

  it("refuses blocklisted or spam-hidden repos before calling GitHub (case-insensitive)", async () => {
    const d = deps({ hidden: ["trustno1-coder/victory-nvidia"] });
    expect(await checkRepo("https://github.com/TrustNo1-Coder/VIctory-NVIDIA", d)).toEqual({ ok: false, reason: MESSAGES.hidden });
    expect(d.calls).toEqual(["/hidden.json"]);
  });

  it("refuses a hidden repo reached through its old name (rename)", async () => {
    const d = deps({ hidden: ["evil/lure"], api: () => json({ ...REPO, full_name: "Evil/Lure" }) });
    expect(await checkRepo("old-owner/old-name", d)).toEqual({ ok: false, reason: MESSAGES.hidden });
  });

  it("fails closed when the hidden list can't be loaded", async () => {
    const d = deps({ hiddenFails: true, api: () => json(REPO) });
    expect(await checkRepo("acme/rocket", d)).toEqual({ ok: false, reason: MESSAGES.checkUnavailable });
    expect(d.calls).toEqual(["/hidden.json"]);
  });

  it("refuses missing/private, empty and disabled repos", async () => {
    expect(await checkRepo("acme/ghost", deps({ api: () => json({ message: "Not Found" }, 404) }))).toEqual({
      ok: false,
      reason: MESSAGES.notFound("acme/ghost"),
    });
    expect(await checkRepo("acme/empty", deps({ api: () => json({ ...REPO, size: 0 }) }))).toEqual({ ok: false, reason: MESSAGES.empty });
    expect(await checkRepo("acme/off", deps({ api: () => json({ ...REPO, disabled: true }) }))).toEqual({ ok: false, reason: MESSAGES.unavailable });
    expect(await checkRepo("acme/dmca", deps({ api: () => json({}, 451) }))).toEqual({ ok: false, reason: MESSAGES.unavailable });
  });

  it("degrades to unverified on GitHub rate limits and network errors", async () => {
    const limited403 = deps({ api: () => json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" }) });
    expect(await checkRepo("acme/rocket", limited403)).toEqual({ ok: true, url: "https://github.com/acme/rocket", verified: false, note: MESSAGES.unverified });
    const limited429 = deps({ api: () => json({}, 429) });
    expect(await checkRepo("acme/rocket", limited429)).toMatchObject({ ok: true, verified: false, note: MESSAGES.unverified });
    const offline = deps({
      api: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(await checkRepo("acme/rocket", offline)).toMatchObject({ ok: true, verified: false, note: MESSAGES.offline });
    const broken = deps({ api: () => new Response("<html>", { status: 200 }) });
    expect(await checkRepo("acme/rocket", broken)).toMatchObject({ ok: true, verified: false });
  });

  it("still refuses hidden repos when GitHub is rate-limited", async () => {
    const d = deps({ hidden: ["evil/lure"], api: () => json({}, 429) });
    expect(await checkRepo("evil/lure", d)).toEqual({ ok: false, reason: MESSAGES.hidden });
  });

  it("caches the hidden list after the first success only", async () => {
    let n = 0;
    const load = hiddenLoader(async () => (++n === 1 ? new Response("", { status: 503 }) : json({ h: [] })));
    await expect(load()).rejects.toThrow();
    await load();
    await load();
    expect(n).toBe(2);
  });
});

describe("checkSponsorUrl", () => {
  it("accepts https links and refuses hidden GitHub repos", async () => {
    const d = deps({ hidden: ["evil/lure"] });
    expect(await checkSponsorUrl("https://acme.dev", d)).toEqual({ ok: true, url: "https://acme.dev/", verified: true });
    expect(await checkSponsorUrl("http://acme.dev", d)).toEqual({ ok: false, reason: MESSAGES.badSponsorUrl });
    expect(await checkSponsorUrl("https://github.com/Evil/Lure", d)).toEqual({ ok: false, reason: MESSAGES.hidden });
    expect(await checkSponsorUrl("https://github.com/acme/rocket", d)).toMatchObject({ ok: true });
  });
});

describe("booking message", () => {
  it("names the package and the link", () => {
    expect(bookingMessage("story", "https://github.com/acme/rocket")).toBe(
      "Hi @gitrepos.si! I'd like to book the Instagram Story ($2.99).\nRepo: https://github.com/acme/rocket",
    );
    expect(bookingMessage("reel", "https://github.com/acme/rocket")).toBe(
      "Hi @gitrepos.si! I'd like to book the Instagram Reel ($5).\nRepo: https://github.com/acme/rocket",
    );
    expect(bookingMessage("sponsor", "https://acme.dev/")).toBe(
      "Hi @gitrepos.si! I'd like to book the website sidebar sponsor slot ($39 / 7 days).\nLink: https://acme.dev/",
    );
  });

  it("names the banner, and prices every package in the visitor's currency", () => {
    expect(bookingMessage("banner", "https://acme.dev/")).toBe(
      "Hi @gitrepos.si! I'd like to book the top banner sponsor slot ($200 / month).\nLink: https://acme.dev/",
    );
    expect(bookingMessage("banner", "https://acme.dev/", true, "GBP")).toMatch(/top banner sponsor slot \(£200 \/ month\)/);
    expect(bookingMessage("banner", "https://acme.dev/", true, "EUR")).toMatch(/top banner sponsor slot \(€200 \/ month\)/);
    expect(packageLabel("story", "GBP")).toBe("Instagram Story (£2.99)");
    expect(packageLabel("sponsor", "EUR")).toBe("website sidebar sponsor slot (€39 / 7 days)");
  });

  it("flags an unverified repo", () => {
    expect(bookingMessage("reel", "https://github.com/acme/rocket", false)).toMatch(/couldn't verify/);
  });

  it("matches the spec prices and the DM link", () => {
    expect(PACKAGES.map((p) => [p.id, priceLabel(p.id, "USD"), wasLabel(p.id, "USD"), p.needs])).toEqual([
      ["story", "$2.99", "$15", "repo"],
      ["reel", "$5", "$25", "repo"],
      ["sponsor", "$39", null, "url"],
      ["banner", "$200", null, "url"],
    ]);
    expect(PACKAGES.map((p) => [p.id, priceLabel(p.id, "GBP"), priceLabel(p.id, "EUR")])).toEqual([
      ["story", "£2.99", "€2.99"],
      ["reel", "£5", "€5"],
      ["sponsor", "£39", "€39"],
      ["banner", "£200", "€200"],
    ]);
    expect(INSTAGRAM_DM_URL).toBe("https://ig.me/m/gitrepos.si");
    expect(PAYMENT_NOTE).toBe("We confirm your slot by DM first; you only pay once we've approved your repo.");
  });
});

describe("browser hash", () => {
  it("equals the build's hiddenHash (so /hidden.json matches)", async () => {
    for (const n of ["evil/lure", "TrustNo1-Coder/VIctory-NVIDIA", "a/b.c_d-e"]) expect(await hashName(n)).toBe(hiddenHash(n));
  });
});

describe("sponsors config", () => {
  const s = (o: Partial<Sponsor> = {}): Sponsor => ({
    id: "acme",
    slot: "sidebar",
    name: "Acme",
    url: "https://acme.dev",
    text: "Rockets for open source.",
    logo: null,
    start: "2026-12-01",
    end: "2026-12-07",
    ...o,
  });

  it("is active on its dates, inclusive (UTC)", () => {
    expect(isSponsorActive(s(), "2026-11-30")).toBe(false);
    expect(isSponsorActive(s(), "2026-12-01")).toBe(true);
    expect(isSponsorActive(s(), "2026-12-07")).toBe(true);
    expect(isSponsorActive(s(), "2026-12-08")).toBe(false);
  });

  it("shows one sponsor, earliest start first", () => {
    const list = [s({ id: "b", start: "2026-12-03", end: "2026-12-09" }), s({ id: "a" })];
    expect(activeSponsor(list, "2026-12-04", "sidebar")?.id).toBe("a");
    expect(activeSponsor(list, "2026-12-08", "sidebar")?.id).toBe("b");
    expect(activeSponsor(list, "2026-12-10", "sidebar")).toBeNull();
    expect(activeSponsor([], "2026-12-04", "sidebar")).toBeNull();
  });

  it("banner sponsors run on their dates and never mix with the sidebar slot", () => {
    const banner = s({ id: "ban", slot: "banner", start: "2026-12-01", end: "2026-12-31" });
    const side = s({ id: "side", start: "2026-11-25", end: "2026-12-05" });
    const list = [side, banner];
    expect(activeSponsor(list, "2026-11-30", "banner")).toBeNull(); // before start
    expect(activeSponsor(list, "2026-12-01", "banner")?.id).toBe("ban"); // first day
    expect(activeSponsor(list, "2026-12-31", "banner")?.id).toBe("ban"); // last day
    expect(activeSponsor(list, "2027-01-01", "banner")).toBeNull(); // after end
    expect(activeSponsor(list, "2026-12-03", "sidebar")?.id).toBe("side");
    expect(activeSponsor(list, "2026-12-10", "sidebar")).toBeNull(); // the banner never fills the sidebar
    const later = s({ id: "ban2", slot: "banner", start: "2026-12-15", end: "2027-01-15" });
    expect(activeSponsor([later, banner], "2026-12-20", "banner")?.id).toBe("ban"); // earliest start wins
    expect(activeSponsor([later, banner], "2027-01-02", "banner")?.id).toBe("ban2");
  });

  it("requires a valid slot, with a shorter text limit for the banner", () => {
    const { sponsors, errors } = validateSponsors({
      sponsors: [
        s({ id: "side-90", text: "x".repeat(SPONSOR_TEXT_MAX) }),
        s({ id: "ban-80", slot: "banner", text: "x".repeat(BANNER_TEXT_MAX) }),
        s({ id: "ban-81", slot: "banner", text: "x".repeat(BANNER_TEXT_MAX + 1) }),
        { ...s({ id: "no-slot" }), slot: undefined },
        { ...s({ id: "bad-slot" }), slot: "footer" },
        s({ id: "side-90", slot: "banner" }), // ids are unique across both slots
      ],
    });
    expect(sponsors.map((x) => [x.id, x.slot])).toEqual([
      ["side-90", "sidebar"],
      ["ban-80", "banner"],
    ]);
    expect(errors).toEqual([
      "sponsors[2] (ban-81): text is longer than 80 characters",
      'sponsors[3] (no-slot): slot must be "banner" or "sidebar"',
      'sponsors[4] (bad-slot): slot must be "banner" or "sidebar"',
      "sponsors[5] (side-90): id is duplicated",
    ]);
  });

  it("drops invalid entries with a reason", () => {
    const { sponsors, errors } = validateSponsors({
      sponsors: [
        s(),
        s({ id: "acme" }),
        s({ id: "http", url: "http://acme.dev" }),
        s({ id: "long", text: "x".repeat(91) }),
        s({ id: "date", start: "2026-02-30" }),
        s({ id: "order", start: "2026-12-09", end: "2026-12-01" }),
        s({ id: "logo", logo: "javascript:alert(1)" }),
        s({ id: "logo-ok", logo: "/sponsors/acme.png" }),
      ],
    });
    expect(sponsors.map((x) => x.id)).toEqual(["acme", "logo-ok"]);
    expect(errors).toHaveLength(6);
    expect(validateSponsors({}).errors).toHaveLength(1);
  });

  it("the committed config files are valid", () => {
    expect(validateSponsors(sponsorsJson).errors).toEqual([]);
    const r = validateResults(resultsJson);
    // Every number given in the file must survive validation (nothing silently dropped).
    const given = (o: Record<string, unknown>) => Object.values(o).filter((v) => v !== null).length;
    expect(given(resultsJson.story) + given(resultsJson.reel)).toBe(given({ ...r.story }) + given({ ...r.reel }));
  });

  it("results stay hidden until a number is filled in", () => {
    expect(hasResults(validateResults({ story: {}, reel: {} }))).toBe(false);
    expect(hasResults(validateResults({ story: { views: 1200 } }))).toBe(true);
    expect(validateResults({ reel: { engagementRate: 250, views: -1 } }).reel).toEqual({ views: null, reach: null, engagementRate: null });
  });
});

describe("no placeholder text", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : /\.(tsx?|md)$/.test(f) ? [p] : [];
    });

  it("app/ and components/ contain no launch placeholders", () => {
    const offenders = [...files("app"), ...files("components")].filter((f) =>
      /<Placeholder\b|\[(contact email|operator name|country)\]|>(contact email|operator name|country)<\/Placeholder>|TODO:? (contact|email)/i.test(
        readFileSync(f, "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
