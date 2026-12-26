/** The video's week and times, UK local (follows GMT/BST). Pure. */
import { ukParts, ukToUtc } from "@/lib/social/schedule";
import type { LongformConfig } from "./config";

const DAY = 86_400_000;

export interface Week {
  /** The Sunday, YYYY-MM-DD. */
  sunday: string;
  publishAt: Date;
  id: string;
}

/** A UK wall-clock time on a UK date. */
export function ukAt(date: string, hhmm: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  return ukToUtc(y, m, d, hh, mm);
}

/** The week a run works on: the next publish time still ahead by at least `leadMs`. */
export function weekFor(now: Date, cfg: Pick<LongformConfig, "publish">, leadMs = 0): Week {
  for (let i = 0; i < 15; i++) {
    // Noon UTC is the same calendar day in the UK all year.
    const noon = new Date(Date.UTC(ukParts(now).year, ukParts(now).month - 1, ukParts(now).day, 12) + i * DAY);
    if (ukParts(noon).weekday !== cfg.publish.weekday) continue;
    const sunday = noon.toISOString().slice(0, 10);
    const publishAt = ukAt(sunday, cfg.publish.time);
    if (publishAt.getTime() - now.getTime() > leadMs) return { sunday, publishAt, id: `longform-${sunday}` };
  }
  throw new Error("no publish day found");
}

/**
 * When the teaser goes out: its time, or later when another post is close or its time has passed.
 * Null when nothing is free by `latest`.
 */
export function teaserSlot(now: Date, sunday: string, cfg: Pick<LongformConfig, "teaser">, others: readonly number[], leadMin = 6): Date | null {
  const gap = cfg.teaser.gapMinutes * 60_000;
  const last = ukAt(sunday, cfg.teaser.latest).getTime();
  for (let t = ukAt(sunday, cfg.teaser.time).getTime(); t <= last; t += 5 * 60_000) {
    if (t - now.getTime() < leadMin * 60_000) continue;
    if (others.every((o) => Math.abs(o - t) >= gap)) return new Date(t);
  }
  return null;
}

/** The weekly render: Saturday 10:00 to Sunday 14:00 UK (the cron Worker starts it in the same hours). */
export function inRenderWindow(now: Date): boolean {
  const p = ukParts(now);
  return (p.weekday === "Sat" && p.hour >= 10) || (p.weekday === "Sun" && p.hour < 14);
}
