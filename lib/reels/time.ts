/**
 * Reel slot timing, all in UK local time (Europe/London, GMT/BST). The pickup window and the
 * publish time come from config/reels.json; UTC instants are computed from the row's own date,
 * never from a fixed offset.
 */
import { ukParts, ukToUtc } from "@/lib/social/schedule";

const MIN = 60_000;
/** The gitrepos-cron Worker ticks every 10 minutes. */
export const TICK_MS = 10 * MIN;

export interface ReelsTimes {
  time: string; // "20:42"
  window: { start: string; cutoff: string }; // "19:30", "20:25"
}

const hm = (s: string): [number, number] => {
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`bad time "${s}" (HH:MM)`);
  return [Number(m[1]), Number(m[2])];
};

/** "YYYY-MM-DD" of `now` in the UK. */
export function ukDate(now: Date): string {
  const p = ukParts(now);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** UK wall time on a UK date -> UTC instant. */
export function ukAt(dateUk: string, time: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateUk);
  if (!m) throw new Error(`bad date "${dateUk}" (YYYY-MM-DD)`);
  const [hh, mm] = hm(time);
  return ukToUtc(Number(m[1]), Number(m[2]), Number(m[3]), hh, mm);
}

/** Publish instant for a reel dated `dateUk`. */
export const dueAt = (dateUk: string, t: ReelsTimes) => ukAt(dateUk, t.time);
export const windowStart = (dateUk: string, t: ReelsTimes) => ukAt(dateUk, t.window.start);
export const cutoffAt = (dateUk: string, t: ReelsTimes) => ukAt(dateUk, t.window.cutoff);

/** Inside today's pickup window [start, cutoff). */
export function inWindow(now: Date, t: ReelsTimes): boolean {
  const d = ukDate(now);
  return now >= windowStart(d, t) && now < cutoffAt(d, t);
}

/**
 * A run that belongs to today's window: started in it, or shortly after the cutoff (an Actions
 * run queued at 20:20 may start a few minutes late). Such a run settles the slot; any other run
 * only reports.
 */
export function windowRun(now: Date, t: ReelsTimes, graceMs = 15 * MIN): boolean {
  const d = ukDate(now);
  return now >= windowStart(d, t) && now.getTime() < cutoffAt(d, t).getTime() + graceMs;
}

/** No later Worker tick falls before the cutoff, so this run must settle the slot itself. */
export const lastTickBeforeCutoff = (now: Date, t: ReelsTimes) => now.getTime() + TICK_MS >= cutoffAt(ukDate(now), t).getTime();
