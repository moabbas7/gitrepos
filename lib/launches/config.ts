/** config/launches.json, validated. Only Mir edits it; no code writes it. */
import launchesJson from "@/config/launches.json";
import type { ExtrasMode } from "@/lib/extras/store";

export interface Company {
  /** As written on the cover: "Claude just launched X". */
  name: string;
  aliases: string[];
}

export interface Source {
  id: string;
  /** Shown as the source on slides and /latest. */
  label: string;
  kind: "feed" | "anthropic-news";
  /** Company whose own site this is, or null for a news site. */
  official: string | null;
  url: string;
  rejectCategories?: string[];
}

export interface LaunchesConfig {
  mode: ExtrasMode;
  window: { start: string; end: string };
  gapMinutes: number;
  leadMinutes: number;
  maxAgeHours: number;
  companies: Company[];
  sources: Source[];
}

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseLaunchesConfig(raw: unknown): LaunchesConfig {
  const c = raw as LaunchesConfig;
  const errors: string[] = [];
  if (c?.mode !== "dry-run" && c?.mode !== "live") errors.push(`mode must be "dry-run" or "live" (got ${JSON.stringify(c?.mode)})`);
  if (!HM.test(c?.window?.start ?? "") || !HM.test(c?.window?.end ?? "") || c.window.start >= c.window.end) errors.push("window needs start < end as HH:MM");
  for (const k of ["gapMinutes", "leadMinutes", "maxAgeHours"] as const) if (!(Number(c?.[k]) > 0)) errors.push(`${k} must be a positive number`);
  if (c?.gapMinutes < 60) errors.push("gapMinutes must be at least 60");
  const names = new Set((c?.companies ?? []).map((x) => x.name));
  if (!names.size || c.companies.some((x) => !x.aliases?.length)) errors.push("companies need a name and aliases");
  const ids = new Set<string>();
  for (const s of c?.sources ?? []) {
    if (!s.id || ids.has(s.id)) errors.push(`source id "${s.id}" must be unique`);
    ids.add(s.id);
    if (!/^https:\/\//.test(s.url ?? "")) errors.push(`${s.id}: url must be https`);
    if (s.official !== null && !names.has(s.official)) errors.push(`${s.id}: official must be a company name or null`);
    if (s.kind !== "feed" && s.kind !== "anthropic-news") errors.push(`${s.id}: unknown kind`);
  }
  if (!ids.size) errors.push("needs sources");
  if (errors.length) throw new Error(`config/launches.json: ${errors.join("; ")}`);
  return c;
}

export const LAUNCHES: LaunchesConfig = parseLaunchesConfig(launchesJson);
