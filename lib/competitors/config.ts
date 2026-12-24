/** config/competitors.json, validated. Only Mir edits it; no code writes it. */
import competitorsJson from "@/config/competitors.json";

export interface CompetitorsConfig {
  competitors: "on" | "off";
  accounts: string[];
  posts: number;
  site: string;
}

/** The accounts end up on a command line, so the format is strict. */
const HANDLE = /^[a-z0-9_][a-z0-9._]{0,29}$/;

export function parseCompetitorsConfig(raw: unknown): CompetitorsConfig {
  const c = (raw ?? {}) as Partial<CompetitorsConfig>;
  const bad = (what: string) => new Error(`config/competitors.json: ${what}`);
  if (c.competitors !== "on" && c.competitors !== "off") throw bad('competitors must be "on" or "off"');
  if (!Array.isArray(c.accounts) || !c.accounts.every((a) => typeof a === "string" && HANDLE.test(a))) throw bad("accounts must be Instagram handles in lower case, without @");
  if (new Set(c.accounts).size !== c.accounts.length) throw bad("accounts must be unique");
  if (!Number.isInteger(c.posts) || c.posts! < 1 || c.posts! > 12) throw bad("posts must be 1 to 12");
  if (typeof c.site !== "string" || !URL.canParse(c.site) || new URL(c.site).protocol !== "https:") throw bad("site must be an https URL");
  return { competitors: c.competitors, accounts: c.accounts, posts: c.posts!, site: c.site };
}

/** Read on use, so a broken file can only stop the competitors step. */
export const competitorsConfig = () => parseCompetitorsConfig(competitorsJson);
