/**
 * The `schedule` sheet of the Excel log (pure): what is planned for each of the next 14 UK days, so
 * Instinct knows how many reels to make and by when. Rewritten whole by every learning run.
 */
import { slotsOn, type ReelsConfig } from "@/lib/reels/config";
import { ukDate } from "@/lib/reels/time";
import type { SocialConfig } from "@/lib/social/config";
import { slotsBetween, ukParts, ukToUtc } from "@/lib/social/schedule";
import { themeById } from "@/lib/social/themes";

export const SCHEDULE = "schedule";
export const SCHEDULE_DAYS = 14;
export const SCHEDULE_HEADER = ["date_uk", "weekday", "carousel", "launch_possible", "reels_wanted", "reel_slots", "ready_by"] as const;
export type ScheduleRow = Record<(typeof SCHEDULE_HEADER)[number], string>;

/** A carousel already generated: its slot id and theme id (from social_posts). */
export interface KnownCarousel {
  id: string;
  theme: string | null;
}

const DAY = 86_400_000;
const WEEKDAY_NAME: Record<string, string> = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday" };

/** UK days from today (YYYY-MM-DD), `n` of them. */
export function ukDaysFrom(now: Date, n: number): string[] {
  const out: string[] = [];
  const p = ukParts(now);
  for (let i = 0; i < n; i++) out.push(ukDate(new Date(ukToUtc(p.year, p.month, p.day, 12, 0).getTime() + i * DAY)));
  return out;
}

export function scheduleRows(now: Date, social: Pick<SocialConfig, "daily" | "dailyDays" | "weekly">, reels: Pick<ReelsConfig, "slots">, known: readonly KnownCarousel[], days = SCHEDULE_DAYS): ScheduleRow[] {
  return ukDaysFrom(now, days).map((date) => {
    const [y, m, d] = date.split("-").map(Number);
    const carousels = slotsBetween(ukToUtc(y, m, d, 0, 0), ukToUtc(y, m, d + 1, 0, 0), social).map((s) => {
      const hm = `${String(ukParts(s.at).hour).padStart(2, "0")}:${String(ukParts(s.at).minute).padStart(2, "0")}`;
      if (s.kind === "weekly") return `yes ${hm} (weekly recap)`;
      const theme = known.find((k) => k.id === s.id)?.theme;
      return `yes ${hm} (theme: ${theme ? (themeById(theme)?.label ?? theme) : "tbd"})`;
    });
    const slots = slotsOn(reels, date);
    return {
      date_uk: date,
      weekday: WEEKDAY_NAME[ukParts(ukToUtc(y, m, d, 12, 0)).weekday],
      carousel: carousels.join("; ") || "no",
      launch_possible: "yes",
      reels_wanted: String(slots.length),
      reel_slots: slots.map((s) => `${s.time} ${s.slot}`).join(", "),
      ready_by: slots.map((s) => s.readyBy).join(", "),
    };
  });
}

/** The whole sheet: header and the fresh rows (old days drop off, nothing else is kept). */
export const scheduleSheet = (rows: readonly ScheduleRow[]): string[][] => [[...SCHEDULE_HEADER], ...rows.map((r) => SCHEDULE_HEADER.map((h) => r[h]))];

/** One line for the daily brief: today's reels and where to find the rest. */
export function scheduleBriefLine(rows: readonly ScheduleRow[]): string {
  const t = rows[0];
  if (!t) return "";
  const slots = t.reel_slots.split(", ").filter(Boolean);
  const ready = t.ready_by.split(", ");
  const list = slots.map((s, i) => `${s} ready by ${ready[i]}`).join(", ");
  return `TODAY (${t.weekday}): ${t.reels_wanted} reel${t.reels_wanted === "1" ? "" : "s"} wanted (${list}). The next ${rows.length} days are in the schedule sheet.`;
}
