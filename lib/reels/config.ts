/** config/reels.json, validated. Only Mir edits it; no code writes it. */
import { ukParts } from "@/lib/social/schedule";
import type { ReelsMode } from "./journal";
import { cutoffAt, ukDate, windowRun, type ReelsTimes } from "./time";

export type ReelSlotName = "morning" | "evening";
export type Weekday = "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun";
export const WEEKDAYS: readonly Weekday[] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** One daily reel slot (UK local times). The workbook's `slot` column names it. */
export interface ReelSlot extends ReelsTimes {
  slot: ReelSlotName;
  /** UK weekdays the slot runs on. */
  days: Weekday[];
  /** What Instinct is asked for: the package READY by this time (UK). */
  readyBy: string;
}

export interface ReelsConfig {
  mode: ReelsMode;
  channel: { id: string; service: "instagram" };
  /** In time order. */
  slots: ReelSlot[];
  /** The one reel Mir approved for the draft test (draft mode only). */
  draftFolder: string | null;
}

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseSlot(raw: unknown, i: number, errors: string[]): ReelSlot | null {
  const s = raw as Partial<ReelSlot> | null;
  const at = `slots[${i}]`;
  const before = errors.length;
  if (s?.slot !== "morning" && s?.slot !== "evening") errors.push(`${at}.slot must be "morning" or "evening"`);
  if (!Array.isArray(s?.days) || !s!.days.length || !s!.days.every((d) => WEEKDAYS.includes(d)) || new Set(s!.days).size !== s!.days.length) errors.push(`${at}.days must be unique weekdays (Mon..Sun)`);
  if (!HM.test(s?.time ?? "")) errors.push(`${at}.time must be HH:MM`);
  if (!HM.test(s?.readyBy ?? "")) errors.push(`${at}.readyBy must be HH:MM`);
  if (!HM.test(s?.window?.start ?? "") || !HM.test(s?.window?.cutoff ?? "")) errors.push(`${at}.window.start and window.cutoff must be HH:MM`);
  else if (!(s!.window!.start < s!.window!.cutoff && s!.window!.cutoff < (s!.time ?? ""))) errors.push(`${at}: window.start < window.cutoff < time is required`);
  else if (HM.test(s?.readyBy ?? "") && s!.readyBy! > s!.window!.cutoff) errors.push(`${at}: readyBy must not be after window.cutoff`);
  if (errors.length > before) return null;
  return { slot: s!.slot!, days: [...s!.days!], time: s!.time!, readyBy: s!.readyBy!, window: { start: s!.window!.start, cutoff: s!.window!.cutoff } };
}

export function parseReelsConfig(raw: unknown): ReelsConfig {
  const c = raw as Partial<ReelsConfig> | null;
  const errors: string[] = [];
  if (!["dry-run", "draft", "live"].includes(c?.mode as string)) errors.push(`mode must be "dry-run", "draft" or "live" (got ${JSON.stringify(c?.mode)})`);
  if (!c?.channel || typeof c.channel.id !== "string" || !/^[0-9a-f]{24}$/.test(c.channel.id)) errors.push("channel.id must be a Buffer channel id");
  if (c?.channel?.service !== "instagram") errors.push('channel.service must be "instagram"');
  const slots: ReelSlot[] = [];
  if (!Array.isArray(c?.slots) || !c!.slots.length) errors.push("slots must be a non-empty list");
  else c!.slots.forEach((s, i) => {
    const p = parseSlot(s, i, errors);
    if (p) slots.push(p);
  });
  if (new Set(slots.map((s) => s.slot)).size !== slots.length) errors.push("slot names must be unique");
  slots.sort((a, b) => a.time.localeCompare(b.time));
  // A run belongs to one slot: windows (plus the 15 min grace) and publish times never overlap.
  for (let i = 1; i < slots.length; i++) if (slots[i].window.start <= slots[i - 1].time) errors.push(`${slots[i].slot} window starts before the ${slots[i - 1].slot} publish time`);
  if (c?.draftFolder !== null && c?.draftFolder !== undefined && !/^gitrepos_insta_\d{3,}$/.test(String(c.draftFolder))) errors.push("draftFolder must be null or gitrepos_insta_NNN");
  if (c?.draftFolder === "gitrepos_insta_000") errors.push("draftFolder can't be the gitrepos_insta_000 test fixture");
  if (errors.length) throw new Error(`config/reels.json: ${errors.join("; ")}`);
  return { mode: c!.mode!, channel: { id: c!.channel!.id, service: "instagram" }, slots, draftFolder: c!.draftFolder ?? null };
}

/** UK weekday of a UK date (YYYY-MM-DD). */
export const ukWeekday = (dateUk: string): Weekday => ukParts(new Date(`${dateUk}T12:00:00Z`)).weekday;

/** The slots that run on a UK date, in time order. */
export const slotsOn = (cfg: Pick<ReelsConfig, "slots">, dateUk: string): ReelSlot[] => cfg.slots.filter((s) => s.days.includes(ukWeekday(dateUk)));

/** Today's slot whose pickup window (plus the grace after its cutoff) `now` falls in, or null. */
export function slotNow(cfg: Pick<ReelsConfig, "slots">, now: Date): ReelSlot | null {
  return slotsOn(cfg, ukDate(now)).find((s) => windowRun(now, s)) ?? null;
}

/** Today's slot for a report outside every window: the next one still to come, else the last one. */
export function slotForReport(cfg: Pick<ReelsConfig, "slots">, now: Date): ReelSlot | null {
  const today = slotsOn(cfg, ukDate(now));
  return today.find((s) => now < cutoffAt(ukDate(now), s)) ?? today.at(-1) ?? null;
}

export const slotByName = (cfg: Pick<ReelsConfig, "slots">, name: string): ReelSlot | null => cfg.slots.find((s) => s.slot === name) ?? null;
