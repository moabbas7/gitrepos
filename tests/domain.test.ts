import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SITE_URL } from "@/lib/site";
import worker, { CANONICAL_ORIGIN, redirectResponse, redirectTarget } from "../redirect/src/index";

type Route = { pattern: string; custom_domain?: boolean };
type Wrangler = {
  name: string;
  workers_dev?: boolean;
  routes?: Route[];
  services?: { binding: string; service: string }[];
  vars?: Record<string, string>;
};
/** wrangler.jsonc with full-line comments stripped (the configs keep comments on their own lines). */
const jsonc = (path: string) => JSON.parse(readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gm, "")) as Wrangler;

const site = jsonc("wrangler.jsonc");
const redirect = jsonc("redirect/wrangler.jsonc");
const cron = jsonc("cron/wrangler.jsonc");
const HOST = "gitrepos.dpdns.org";

describe("redirect Worker", () => {
  it("keeps the path and query, on the canonical host", () => {
    expect(redirectTarget("https://gitrepos.gitrepos.workers.dev/")).toBe(`https://${HOST}/`);
    expect(redirectTarget("https://gitrepos.gitrepos.workers.dev/repo/a/b?x=1&y=%20z")).toBe(`https://${HOST}/repo/a/b?x=1&y=%20z`);
    expect(redirectTarget("https://www.gitrepos.dpdns.org/og/repo/a__b.png")).toBe(`https://${HOST}/og/repo/a__b.png`);
    expect(redirectTarget("https://gitrepos.gitrepos.workers.dev/language/c%2B%2B/")).toBe(`https://${HOST}/language/c%2B%2B/`);
    expect(redirectTarget("https://www.gitrepos.dpdns.org/sitemap.xml#top")).toBe(`https://${HOST}/sitemap.xml`);
    expect(redirectTarget("https://x.test/a", "https://example.org/")).toBe("https://example.org/a");
  });

  it("answers every request with a cacheable 301", async () => {
    const res = await worker.fetch(new Request("https://gitrepos.gitrepos.workers.dev/badge/a/b.svg", { method: "HEAD" }));
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(`https://${HOST}/badge/a/b.svg`);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(redirectResponse(`https://www.${HOST}/promote?p=reel`).headers.get("location")).toBe(`https://${HOST}/promote?p=reel`);
  });
});

describe("one canonical host everywhere", () => {
  it("site URL, redirect target and cron's status check all use the custom domain", () => {
    expect(SITE_URL).toBe(`https://${HOST}`);
    expect(CANONICAL_ORIGIN).toBe(SITE_URL);
    expect(cron.vars?.SITE_URL).toBe(SITE_URL);
  });

  it("the site Worker serves only the custom domain", () => {
    expect(site.name).toBe("gitrepos-site");
    expect(site.workers_dev).toBe(false);
    expect(site.routes).toEqual([{ pattern: HOST, custom_domain: true }]);
    // OpenNext's self-reference binding must name the Worker itself.
    expect(site.services?.find((s) => s.binding === "WORKER_SELF_REFERENCE")?.service).toBe(site.name);
  });

  it("the redirect Worker owns the old workers.dev name and www", () => {
    // gitrepos.gitrepos.workers.dev belongs to whichever Worker is named "gitrepos".
    expect(redirect.name).toBe("gitrepos");
    expect(redirect.workers_dev).toBe(true);
    expect(redirect.routes).toEqual([{ pattern: `www.${HOST}`, custom_domain: true }]);
  });
});
