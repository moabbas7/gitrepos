/**
 * Google AdSense settings (pure; tested). Three switches:
 *  - NEXT_PUBLIC_ADSENSE_CLIENT (ca-pub-…, an Actions variable): publishes /ads.txt and the
 *    google-adsense-account meta tag, for verification and review. No script, no cookies.
 *  - ADSENSE_ENABLED=true (with a valid client): loads the AdSense script, which also shows
 *    Google's certified consent message (AdSense "Privacy & messaging") in the UK/EEA/Switzerland.
 *  - config/ads.json: the ad unit ID per position; a position without one stays collapsed.
 */
import adsJson from "@/config/ads.json";

export const AD_KINDS = ["feed", "sidebar", "inline"] as const;
export type AdSlotKind = (typeof AD_KINDS)[number];

/** Ad heights (px). The frame adds AD_LABEL_HEIGHT for the "Advertisement" label: zero CLS. */
export const AD_SLOT_HEIGHTS: Record<AdSlotKind, number> = { feed: 250, sidebar: 600, inline: 280 };
export const AD_LABEL_HEIGHT = 20;

const CLIENT = /^ca-pub-\d{16}$/;
const SLOT = /^\d{6,20}$/;

/** The publisher ID if it is well formed, else "" (a typo never ships a broken ads.txt). */
export function adsenseClient(raw: string | undefined | null): string {
  const v = (raw ?? "").trim();
  return CLIENT.test(v) ? v : "";
}

export const adsEnabled = (flag: string | undefined | null, client: string) => flag?.trim() === "true" && !!client;

/** The ads.txt line Google expects for AdSense (f08c47fec0942fa0 is Google's certification ID). */
export function adsTxt(client: string): string | null {
  return client ? `google.com, ${client.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0\n` : null;
}

/** Next.js metadata for the AdSense verification meta tag (<meta name="google-adsense-account">). */
export function adsenseMetadata(client: string): { other?: Record<string, string> } {
  return client ? { other: { "google-adsense-account": client } } : {};
}

export interface AdsConfig {
  slots: Record<AdSlotKind, string>;
}

export function validateAdsConfig(raw: unknown): { config: AdsConfig | null; errors: string[] } {
  const errors: string[] = [];
  const slots = (raw as { slots?: Record<string, unknown> } | null)?.slots;
  if (!slots || typeof slots !== "object") return { config: null, errors: ["slots must be an object"] };
  for (const k of AD_KINDS) {
    const v = slots[k];
    if (typeof v !== "string" || (v !== "" && !SLOT.test(v))) errors.push(`slots.${k} must be "" or an ad unit ID (digits)`);
  }
  for (const k of Object.keys(slots)) if (!(AD_KINDS as readonly string[]).includes(k)) errors.push(`unknown slot "${k}"`);
  return { config: errors.length ? null : { slots: slots as AdsConfig["slots"] }, errors };
}

function load(): AdsConfig {
  const { config, errors } = validateAdsConfig(adsJson);
  if (!config) throw new Error(`config/ads.json is invalid:\n${errors.join("\n")}`);
  return config;
}

export const ADS_CONFIG: AdsConfig = load();
