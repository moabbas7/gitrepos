/**
 * AdSense: off by default; the publisher ID alone publishes /ads.txt and the verification meta tag;
 * ADSENSE_ENABLED=true + an ad unit ID turns a position on, in a fixed-height frame (CLS 0).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";

// This file runs with ads switched on (env read at import) and two of three ad units configured.
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_ADSENSE_CLIENT = "ca-pub-1234567890123456";
  process.env.ADSENSE_ENABLED = "true";
});
vi.mock("@/config/ads.json", () => ({ default: { slots: { feed: "1111111111", sidebar: "2222222222", inline: "" } } }));

const { AdSlot, adSlotActive } = await import("@/components/gr/ad-slot");
const { Sidebar } = await import("@/components/gr/sidebar");
const ads = await import("@/lib/ads");
const { ADS_ENABLED, ADSENSE_CLIENT } = await import("@/lib/site");
const { buildSite } = await import("@/lib/site-data/load");
const { EMPTY_SNAPSHOT } = await import("@/lib/site-data/types");
const { emitStatic } = await import("../scripts/emit-static");

describe("AdSense settings", () => {
  it("accepts only a well-formed publisher ID", () => {
    expect(ads.adsenseClient("ca-pub-1234567890123456")).toBe("ca-pub-1234567890123456");
    expect(ads.adsenseClient(" ca-pub-1234567890123456 ")).toBe("ca-pub-1234567890123456");
    for (const bad of ["", undefined, null, "pub-1234567890123456", "ca-pub-123", "ca-pub-12345678901234567", "ca-pub-123456789012345x"]) {
      expect(ads.adsenseClient(bad)).toBe("");
    }
  });

  it("is off unless ADSENSE_ENABLED=true and the ID is valid", () => {
    expect(ads.adsEnabled("true", "ca-pub-1234567890123456")).toBe(true);
    expect(ads.adsEnabled("false", "ca-pub-1234567890123456")).toBe(false);
    expect(ads.adsEnabled(undefined, "ca-pub-1234567890123456")).toBe(false);
    expect(ads.adsEnabled("true", "")).toBe(false);
    expect(ADSENSE_CLIENT).toBe("ca-pub-1234567890123456");
    expect(ADS_ENABLED).toBe(true);
  });

  it("builds the ads.txt line and the verification meta tag", () => {
    expect(ads.adsTxt("ca-pub-1234567890123456")).toBe("google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n");
    expect(ads.adsTxt("")).toBeNull();
    expect(ads.adsenseMetadata("ca-pub-1234567890123456")).toEqual({ other: { "google-adsense-account": "ca-pub-1234567890123456" } });
    expect(ads.adsenseMetadata("")).toEqual({});
  });

  it("validates config/ads.json", async () => {
    const real = (await vi.importActual<{ default: unknown }>("@/config/ads.json")).default;
    expect(ads.validateAdsConfig(real).errors).toEqual([]);
    expect(ads.validateAdsConfig({ slots: { feed: "", sidebar: "", inline: "" } }).errors).toEqual([]);
    expect(ads.validateAdsConfig({ slots: { feed: "abc", sidebar: "", inline: "" } }).errors.join()).toMatch(/slots.feed/);
    expect(ads.validateAdsConfig({ slots: { feed: "", sidebar: "" } }).errors.join()).toMatch(/slots.inline/);
    expect(ads.validateAdsConfig({ slots: { feed: "", sidebar: "", inline: "", banner: "" } }).errors.join()).toMatch(/unknown/);
    expect(ads.validateAdsConfig(null).errors.length).toBeGreaterThan(0);
  });
});

describe("/ads.txt", () => {
  const out = mkdtempSync(join(tmpdir(), "gr-ads-"));
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("is emitted with a publisher ID and removed without one", async () => {
    await emitStatic(buildSite(EMPTY_SNAPSHOT), { og: false, out });
    expect(readFileSync(join(out, "ads.txt"), "utf8")).toBe("google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n");
    await emitStatic(buildSite(EMPTY_SNAPSHOT), { og: false, out, adsenseClient: "" });
    expect(existsSync(join(out, "ads.txt"))).toBe(false);
  });
});

describe("AdSlot", () => {
  const html = (kind: "feed" | "sidebar" | "inline", enabled: boolean) => renderToStaticMarkup(createElement(AdSlot, { kind, enabled }));

  it("renders nothing when ads are off or the position has no ad unit", () => {
    expect(html("feed", false)).toBe("");
    expect(html("inline", true)).toBe(""); // no ad unit ID configured
    expect(adSlotActive("inline", true)).toBe(false);
    expect(adSlotActive("feed", false)).toBe(false);
  });

  it("reserves a fixed height (label + ad) and gives AdSense a fixed-size unit", () => {
    const h = html("feed", true);
    expect(h).toContain(`height:${ads.AD_SLOT_HEIGHTS.feed + ads.AD_LABEL_HEIGHT}px`);
    expect(h).toContain(`height:${ads.AD_SLOT_HEIGHTS.feed}px`);
    expect(h).toContain('data-ad-client="ca-pub-1234567890123456"');
    expect(h).toContain('data-ad-slot="1111111111"');
    expect(h).toContain('data-full-width-responsive="false"');
    expect(h).not.toContain("data-ad-format");
    expect(h).toContain("Advertisement");
    expect(h).not.toContain("<script");
    expect(html("sidebar", true)).toContain("hidden lg:block"); // the 600px unit is desktop only
  });
});

describe("sidebar ad placement", () => {
  const order = (h: string) => {
    const at = (needle: string) => h.indexOf(needle);
    return { sponsor: at("/promote"), ad: at('data-ad-position="sidebar"'), instagram: at("instagram.com") };
  };

  it("never puts the ad right after the sponsor slot", () => {
    const withTopics = buildSite({
      ...EMPTY_SNAPSHOT,
      repos: [1, 2, 3].map((id) => ({ id, owner: `o${id}`, name: `r${id}`, topics: ["cli"], gained7d: 1 })) as never,
    });
    const h = renderToStaticMarkup(createElement(Sidebar, { site: withTopics, adsEnabled: true }));
    const o = order(h);
    expect(o.ad).toBeGreaterThan(h.indexOf("/topic/cli"));
    expect(o.ad).toBeGreaterThan(o.sponsor);

    // Empty snapshot: no topic or language card in between, so the ad goes to the bottom.
    const empty = renderToStaticMarkup(createElement(Sidebar, { site: buildSite(EMPTY_SNAPSHOT), adsEnabled: true }));
    const e = order(empty);
    expect(e.ad).toBeGreaterThan(e.instagram);
  });

  it("has no ad when ads are off", () => {
    expect(renderToStaticMarkup(createElement(Sidebar, { site: buildSite(EMPTY_SNAPSHOT), adsEnabled: false }))).not.toContain("data-ad-position");
  });
});
