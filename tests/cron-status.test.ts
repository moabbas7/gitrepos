import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSite } from "@/lib/site-data/load";
import { EMPTY_SNAPSHOT } from "@/lib/site-data/types";
import { readSiteStatus } from "../cron/src/plan";
import { emitStatic } from "../scripts/emit-static";

const NOW = new Date("2026-11-29T14:00:00Z");
const SITE = "https://gitrepos.dpdns.org";

function fakeFetch(respond: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond(String(input), init);
  }) as typeof fetch;
  return { f, calls };
}

describe("cron Worker: reading the site's /status.json", () => {
  it("reads the file emit-static actually writes (field names stay in sync)", async () => {
    const out = mkdtempSync(join(tmpdir(), "gr-status-"));
    try {
      const snap = { ...EMPTY_SNAPSHOT, generatedAt: "2026-11-29T13:50:33Z", rankingsComputedAt: "2026-11-29T13:46:52Z" };
      await emitStatic(buildSite(snap), { og: false, out });
      const body = readFileSync(join(out, "status.json"), "utf8");
      const { f, calls } = fakeFetch(() => new Response(body, { headers: { "content-type": "application/json" } }));
      const r = await readSiteStatus(f, SITE, NOW, "ua");
      expect(JSON.parse(body).site).toBe(SITE);
      expect(r).toEqual({ rankedAt: "2026-11-29T13:46:52Z", ageMs: 13 * 60_000 + 8_000, error: null });
      expect(calls[0].url).toBe(`${SITE}/status.json?t=${NOW.getTime()}`);
      expect(calls[0].init?.cache).toBe("no-store");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("handles a trailing slash in SITE_URL", async () => {
    const { f, calls } = fakeFetch(() => Response.json({ rankedAt: NOW.toISOString() }));
    await readSiteStatus(f, `${SITE}/`, NOW, "ua");
    expect(calls[0].url.startsWith(`${SITE}/status.json?`)).toBe(true);
  });

  it("reports why it failed instead of a bare null", async () => {
    // What a Worker gets when it fetches another Worker on the same account without
    // global_fetch_strictly_public: Cloudflare's HTML error page for 1042.
    const html = fakeFetch(() => new Response("<html><title>error code: 1042</title></html>", { status: 404, headers: { "content-type": "text/html" } }));
    expect(await readSiteStatus(html.f, SITE, NOW, "ua")).toMatchObject({ rankedAt: null, error: expect.stringMatching(/^HTTP 404: .*1042/) });

    const notJson = fakeFetch(() => new Response("error code: 1042", { status: 200, headers: { "content-type": "text/plain" } }));
    expect((await readSiteStatus(notJson.f, SITE, NOW, "ua")).error).toMatch(/^not JSON \(text\/plain\)/);

    const noField = fakeFetch(() => Response.json({ updatedAt: NOW.toISOString() }));
    expect((await readSiteStatus(noField.f, SITE, NOW, "ua")).error).toBe("status.json has no rankedAt");

    const nullField = fakeFetch(() => Response.json({ rankedAt: null }));
    expect((await readSiteStatus(nullField.f, SITE, NOW, "ua")).error).toBe("status.json has no rankedAt");

    const thrown = fakeFetch(() => {
      throw new Error("network down");
    });
    expect(await readSiteStatus(thrown.f, SITE, NOW, "ua")).toEqual({ rankedAt: null, ageMs: null, error: "fetch failed: network down" });
  });

  it("the Worker config reads the site on its canonical domain and can reach it", () => {
    // Cloudflare blocks Worker-to-Worker fetches on the same account (error 1042) unless this
    // flag sends them over the public internet. This was why /health showed rankedAt: null.
    // The site is a Custom Domain on this account, so the flag is still needed.
    const cfg = JSON.parse(readFileSync("cron/wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
      compatibility_flags?: string[];
      vars: { SITE_URL: string };
    };
    expect(cfg.compatibility_flags).toContain("global_fetch_strictly_public");
    expect(cfg.vars.SITE_URL).toBe(SITE);
    expect(cfg.vars.SITE_URL).not.toMatch(/workers\.dev/);
  });
});
