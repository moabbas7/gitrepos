/** config/longform.json, validated, and the mode gate. Only Mir edits `mode`; no code writes the file. */
import longformJson from "@/config/longform.json";

export type LongMode = "dry-run" | "private" | "live";
const MODES: readonly LongMode[] = ["dry-run", "private", "live"];
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface LongformConfig {
  mode: LongMode;
  voice: string;
  publish: { weekday: "Sun"; time: string };
  teaser: { time: string; latest: string; gapMinutes: number };
  repos: { min: number; max: number };
  repeatDays: number;
  words: { min: number; max: number };
  minutes: { min: number; max: number };
  categoryId: string;
  pronounce: Record<string, string>;
}

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseLongformConfig(raw: unknown): LongformConfig {
  const c = (raw ?? {}) as Partial<LongformConfig>;
  const e: string[] = [];
  if (!MODES.includes(c.mode as LongMode)) e.push(`mode must be "dry-run", "private" or "live" (got ${JSON.stringify(c.mode)})`);
  if (!/^[abefhijpz][fm]_[a-z]+$/.test(String(c.voice))) e.push("voice must be a Kokoro voice such as af_heart");
  if (c.publish?.weekday !== "Sun" || !HM.test(String(c.publish?.time))) e.push('publish must be { "weekday": "Sun", "time": "HH:MM" }');
  if (!HM.test(String(c.teaser?.time)) || !HM.test(String(c.teaser?.latest)) || !(Number(c.teaser?.gapMinutes) >= 0)) e.push("teaser needs time, latest and gapMinutes");
  else if (c.teaser!.time <= String(c.publish?.time) || c.teaser!.latest < c.teaser!.time) e.push("teaser.time must be after publish.time, and latest not before it");
  const range = (name: "repos" | "words" | "minutes", lo: number, hi: number) => {
    const r = c[name];
    if (!r || !(r.min >= lo) || !(r.max <= hi) || r.min > r.max) e.push(`${name} must be a min–max range within ${lo}–${hi}`);
  };
  range("repos", 3, 12);
  range("words", 300, 4000);
  range("minutes", 2, 14.5); // over 15 minutes needs a verified channel
  if (!Number.isInteger(c.repeatDays) || c.repeatDays! < 1) e.push("repeatDays must be a whole number of days");
  if (!/^\d+$/.test(String(c.categoryId))) e.push("categoryId must be a YouTube category id");
  if (e.length) throw new Error(`config/longform.json: ${e.join("; ")}`);
  return { ...(c as LongformConfig), pronounce: c.pronounce ?? {} };
}

export const LONGFORM: LongformConfig = parseLongformConfig(longformJson);

export interface Gate {
  mode: LongMode;
  /** May this run call YouTube at all? */
  uploads: boolean;
  /** May it give the video a publish time, send the teaser and rebuild /latest? */
  publishes: boolean;
  /** Only the cold open, intro and first chapter, as a private video. */
  sample?: true;
}

/**
 * The mode of a run. A run started by hand may choose dry-run, private or sample (a short private
 * video); live only ever comes from the config file.
 */
export function modeGate(configured: LongMode, input: string | undefined): Gate {
  const wanted = (input ?? "").trim() || "config";
  if (wanted !== "config" && wanted !== "dry-run" && wanted !== "private" && wanted !== "sample") throw new Error(`a run can be started as config, dry-run, private or sample, not "${wanted}" (live is only set in config/longform.json)`);
  if (wanted === "sample") return { mode: "private", uploads: true, publishes: false, sample: true };
  const mode = wanted === "config" ? configured : wanted;
  return { mode, uploads: mode !== "dry-run", publishes: mode === "live" };
}
