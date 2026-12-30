/**
 * Post slots in UK local time (Europe/London, follows GMT/BST), converted to UTC instants.
 * Pure: uses Intl only, so it runs in Node, the cron Worker and vitest alike.
 */
import type { SocialConfig } from "./config";
import type { PostKind } from "./types";

const TZ = "Europe/London";
const MIN = 60_000;
const DAY = 86_400_000;
type Weekday = "Sun" | "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat";
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export interface UkParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: Weekday;
}

const fmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  weekday: "short",
  hourCycle: "h23",
});

export function ukParts(d: Date): UkParts {
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    weekday: p.weekday as UkParts["weekday"],
  };
}

/** Minutes the UK is ahead of UTC at instant d (0 in winter, 60 in summer). */
export function ukOffsetMinutes(d: Date): number {
  const p = ukParts(d);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((asUtc - Math.floor(d.getTime() / MIN) * MIN) / MIN);
}

/**
 * UTC instant of a UK wall-clock time. In the spring-forward gap (01:00–02:00 doesn't exist) it
 * returns the instant one hour later; in the autumn overlap it picks the first (BST) occurrence.
 */
export function ukToUtc(year: number, month: number, day: number, hour: number, minute: number): Date {
  const local = Date.UTC(year, month - 1, day, hour, minute);
  let t = local - ukOffsetMinutes(new Date(local)) * MIN;
  t = local - ukOffsetMinutes(new Date(t)) * MIN;
  // Autumn overlap: prefer the earlier (BST) instant if it maps to the same wall time.
  const earlier = t - 60 * MIN;
  const e = ukParts(new Date(earlier));
  if (e.hour === hour && e.minute === minute && e.day === day) t = earlier;
  return new Date(t);
}

const pad = (n: number) => String(n).padStart(2, "0");
const ukDayKey = (p: Pick<UkParts, "year" | "month" | "day">) => `${p.year}-${pad(p.month)}-${pad(p.day)}`;

export interface Slot {
  /** Stable id: daily-2026-12-14-0621 | weekly-2026-12-18 */
  id: string;
  kind: PostKind;
  /** Publish time (UTC instant). */
  at: Date;
  /** UK calendar day of the slot (YYYY-MM-DD). */
  ukDay: string;
}

/** All slots with `from <= at < to`, in time order. */
export function slotsBetween(from: Date, to: Date, cfg: Pick<SocialConfig, "daily" | "dailyDays" | "weekly">): Slot[] {
  const out: Slot[] = [];
  // Walk UK calendar days from the day before `from` to the day after `to`.
  for (let t = from.getTime() - DAY; t <= to.getTime() + DAY; t += DAY) {
    const p = ukParts(new Date(t));
    const day = ukDayKey(p);
    const add = (kind: PostKind, hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      const at = ukToUtc(p.year, p.month, p.day, h, m);
      const id = kind === "daily" ? `daily-${day}-${hhmm.replace(":", "")}` : `weekly-${day}`;
      if (at >= from && at < to && !out.some((s) => s.id === id)) out.push({ id, kind, at, ukDay: day });
    };
    if (cfg.dailyDays.includes(p.weekday)) for (const hhmm of cfg.daily) add("daily", hhmm);
    if (p.weekday === cfg.weekly.weekday) add("weekly", cfg.weekly.time);
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** UK Saturday 00:00 at or before `at` (the start of the recap window). */
export function weekStartUk(at: Date): Date {
  for (let i = 0; i < 8; i++) {
    const p = ukParts(new Date(at.getTime() - i * DAY));
    if (p.weekday === "Sat") {
      const start = ukToUtc(p.year, p.month, p.day, 0, 0);
      if (start <= at) return start;
    }
  }
  throw new Error("no Saturday found");
}

/** "14 DEC 2026" (UK calendar day of `d`). */
export function ukDayLabel(d: Date): string {
  const p = ukParts(d);
  return `${p.day} ${MONTHS[p.month - 1]} ${p.year}`;
}

/** "SAT 5 DEC" */
export function ukShortLabel(d: Date): string {
  const p = ukParts(d);
  return `${p.weekday.toUpperCase()} ${p.day} ${MONTHS[p.month - 1]}`;
}

export function dailyEyebrow(slotAt: Date): string {
  return `TRENDING ON GITHUB · ${ukDayLabel(slotAt)}`;
}

/** "HIDDEN GEMS · 23 DEC 2026" */
export function themeEyebrow(label: string, slotAt: Date): string {
  return `${label.toUpperCase()} · ${ukDayLabel(slotAt)}`;
}

/** "THIS WEEK'S TOP 4 · SAT 5 DEC – FRI 11 DEC" */
export function weeklyEyebrow(slotAt: Date, n: number): string {
  return `THIS WEEK'S TOP ${n} · ${ukShortLabel(weekStartUk(slotAt))} – ${ukShortLabel(slotAt)}`;
}

/** Morning slot (before 12:00 UK) — used for template wording. */
export const isMorning = (slotAt: Date) => ukParts(slotAt).hour < 12;

/** UK calendar day of an instant, YYYY-MM-DD. */
export function ukDay(d: Date): string {
  return ukDayKey(ukParts(d));
}

/**
 * A slot from its id (for skip-post on a slot that isn't generated yet). Null if the id isn't a
 * real slot of this schedule.
 */
export function slotFromId(id: string, cfg: Pick<SocialConfig, "daily" | "dailyDays" | "weekly">): Slot | null {
  const m = /^(daily|weekly)-(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})(\d{2}))?$/.exec(id);
  if (!m) return null;
  const [, kind, y, mo, d, hh, mm] = m;
  const day = `${y}-${mo}-${d}`;
  const at = (h: number, min: number) => ukToUtc(Number(y), Number(mo), Number(d), h, min);
  if (kind === "daily") {
    if (!hh || !cfg.daily.includes(`${hh}:${mm}`)) return null;
    const slot: Slot = { id, kind: "daily", at: at(Number(hh), Number(mm)), ukDay: day };
    return cfg.dailyDays.includes(ukParts(slot.at).weekday) ? slot : null;
  }
  if (hh) return null;
  const [wh, wm] = cfg.weekly.time.split(":").map(Number);
  const slot: Slot = { id, kind: "weekly", at: at(wh, wm), ukDay: day };
  return ukParts(slot.at).weekday === cfg.weekly.weekday ? slot : null;
}
