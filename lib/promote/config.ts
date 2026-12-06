/**
 * Hand-edited config for /promote and the sponsor slots (top banner + sidebar) (config/*.json). Imported at build
 * time, so the hourly build picks up edits. Invalid entries are dropped (and reported by the
 * config test), never shown half-broken.
 */
import resultsJson from "@/config/promote-results.json";
import sponsorsJson from "@/config/sponsors.json";
import type { SponsorCardData } from "@/lib/types";

export const SPONSOR_SLOTS = ["banner", "sidebar"] as const;
/** "banner": the bar above the header on every page; "sidebar": the card at the top of the sidebar. */
export type SponsorSlot = (typeof SPONSOR_SLOTS)[number];

export interface Sponsor {
  id: string;
  slot: SponsorSlot;
  name: string;
  url: string;
  text: string;
  logo: string | null;
  /** YYYY-MM-DD, inclusive (UTC) */
  start: string;
  /** YYYY-MM-DD, inclusive (UTC) */
  end: string;
}

export const SPONSOR_TEXT_MAX = 90;
/** The banner is one line on every page, so its text is shorter. */
export const BANNER_TEXT_MAX = 80;
export const textMax = (slot: SponsorSlot) => (slot === "banner" ? BANNER_TEXT_MAX : SPONSOR_TEXT_MAX);
const isSlot = (v: unknown): v is SponsorSlot => typeof v === "string" && (SPONSOR_SLOTS as readonly string[]).includes(v);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const isDay = (s: unknown): s is string => typeof s === "string" && DAY.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const isHttps = (s: unknown): s is string => {
  if (typeof s !== "string") return false;
  try {
    return new URL(s).protocol === "https:";
  } catch {
    return false;
  }
};
const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;

/** Validates the sponsors file; returns the good entries and a message per bad one. */
export function validateSponsors(raw: unknown): { sponsors: Sponsor[]; errors: string[] } {
  const list = (raw as { sponsors?: unknown })?.sponsors;
  if (!Array.isArray(list)) return { sponsors: [], errors: ["`sponsors` must be an array"] };
  const sponsors: Sponsor[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  list.forEach((s: Record<string, unknown>, i) => {
    const where = `sponsors[${i}]${nonEmpty(s?.id) ? ` (${s.id})` : ""}`;
    const problems: string[] = [];
    if (!nonEmpty(s?.id)) problems.push("id is required");
    else if (ids.has(s.id)) problems.push("id is duplicated");
    if (!isSlot(s?.slot)) problems.push(`slot must be "banner" or "sidebar"`);
    if (!nonEmpty(s?.name)) problems.push("name is required");
    if (!isHttps(s?.url)) problems.push("url must be an https URL");
    if (!nonEmpty(s?.text)) problems.push("text is required");
    else if (isSlot(s?.slot) && s.text.trim().length > textMax(s.slot)) problems.push(`text is longer than ${textMax(s.slot)} characters`);
    const logo = s?.logo ?? null;
    if (logo !== null && !(isHttps(logo) || (typeof logo === "string" && /^\/sponsors\/[A-Za-z0-9._-]+$/.test(logo)))) {
      problems.push("logo must be /sponsors/<file> or an https URL");
    }
    if (!isDay(s?.start)) problems.push("start must be YYYY-MM-DD");
    if (!isDay(s?.end)) problems.push("end must be YYYY-MM-DD");
    if (isDay(s?.start) && isDay(s?.end) && s.end < s.start) problems.push("end is before start");
    if (problems.length) {
      errors.push(`${where}: ${problems.join("; ")}`);
      return;
    }
    ids.add(s.id as string);
    sponsors.push({
      id: (s.id as string).trim(),
      slot: s.slot as SponsorSlot,
      name: (s.name as string).trim(),
      url: s.url as string,
      text: (s.text as string).trim(),
      logo: logo as string | null,
      start: s.start as string,
      end: s.end as string,
    });
  });
  return { sponsors, errors };
}

/** True when `day` (YYYY-MM-DD, UTC) is within the sponsor's dates, inclusive. */
export const isSponsorActive = (s: Sponsor, day: string) => s.start <= day && day <= s.end;

/** The one sponsor shown in `slot` on `day`: the earliest start wins (then id, for determinism). */
export function activeSponsor(list: readonly Sponsor[], day: string, slot: SponsorSlot): Sponsor | null {
  return [...list].filter((s) => s.slot === slot && isSponsorActive(s, day)).sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id))[0] ?? null;
}

export const sponsorCard = (s: Sponsor): SponsorCardData => ({ id: s.id, company: s.name, tagline: s.text, url: s.url, logoUrl: s.logo });

export const SPONSORS: readonly Sponsor[] = validateSponsors(sponsorsJson).sponsors;

/** The sponsor for a build: the UTC day of the snapshot (deterministic for the same data). */
export const sponsorForBuild = (generatedAt: string, slot: SponsorSlot) => activeSponsor(SPONSORS, generatedAt.slice(0, 10), slot);

export interface ResultStats {
  views: number | null;
  reach: number | null;
  engagementRate: number | null;
}
export interface PromoteResults {
  updated: string | null;
  story: ResultStats;
  reel: ResultStats;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const stats = (v: unknown): ResultStats => {
  const o = (v ?? {}) as Record<string, unknown>;
  const rate = num(o.engagementRate);
  return { views: num(o.views), reach: num(o.reach), engagementRate: rate !== null && rate <= 100 ? rate : null };
};

export function validateResults(raw: unknown): PromoteResults {
  const o = (raw ?? {}) as Record<string, unknown>;
  return { updated: nonEmpty(o.updated) ? o.updated.trim() : null, story: stats(o.story), reel: stats(o.reel) };
}

/** Whether a package row has any number to show; the section is hidden when neither has. */
export const hasStats = (s: ResultStats) => s.views !== null || s.reach !== null || s.engagementRate !== null;
export const hasResults = (r: PromoteResults) => hasStats(r.story) || hasStats(r.reel);

export const PROMOTE_RESULTS: PromoteResults = validateResults(resultsJson);
