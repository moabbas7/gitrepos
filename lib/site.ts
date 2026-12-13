import { adsEnabled, adsenseClient } from "./ads";

/** Public site URL (canonical, sitemap, robots, JSON-LD, OG, badges). NEXT_PUBLIC_SITE_URL overrides it (e.g. http://localhost:8787 in preview). */
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || "https://gitrepos.dpdns.org").replace(/\/$/, "");
export const SITE_NAME = "GitRepos";
export const INSTAGRAM_HANDLE = "gitrepos.si";
export const INSTAGRAM_URL = "https://www.instagram.com/gitrepos.si/";
/** Public repo of the data branch (CC0 history). */
export const DATA_REPO_URL = "https://github.com/moabbas7/gitrepos/tree/data";
/** Cloudflare Web Analytics token (cookieless). The beacon is only added when this is set. */
export const CF_BEACON_TOKEN = process.env.NEXT_PUBLIC_CF_BEACON_TOKEN || "";
/**
 * AdSense publisher ID (ca-pub-…), from the NEXT_PUBLIC_ADSENSE_CLIENT Actions variable. On its
 * own it only publishes /ads.txt and the google-adsense-account meta tag (see lib/ads.ts).
 */
export const ADSENSE_CLIENT = adsenseClient(process.env.NEXT_PUBLIC_ADSENSE_CLIENT);
/** ADSENSE_ENABLED=true + a valid publisher ID: the AdSense script loads and ad slots render. */
export const ADS_ENABLED = adsEnabled(process.env.ADSENSE_ENABLED, ADSENSE_CLIENT);
