/**
 * The only place a posting job reads what was learned. It can do two things: put the day's allowed
 * themes in another order, and name one of the fixed hook styles. Everything after that (repo
 * selection, spam guard, content filter, theme guardrails, caption and hook checks, read-back) runs
 * exactly as before. With the switch off, no weights, old weights or any error: the plain rotation.
 */
import { createHash } from "node:crypto";
import type { Db } from "@/lib/db/types";
import { themeOrder, THEMES, type Theme } from "@/lib/social/themes";
import { learningConfig, type LearningConfig } from "./config";
import { HOOK_STYLES, isHookStyle, type HookStyle } from "./hooks";
import { MAX_WEIGHT, MIN_SAMPLES, MIN_WEIGHT } from "./learn";

const DAY = 86_400_000;
export const EXPLOIT_SHARE = 0.7;
/** A weight above this is a proven winner. */
const WINNER = 1.02;
/** Days a winner waits before it is favoured again (the same theme is never used two days running). */
const REST_DAYS = 2;
/** A theme not used for this long goes first on the next exploring day. */
const OVERDUE_DAYS = 45;
/** Weights this old mean the learner has stopped: back to the rotation. */
const STALE_DAYS = 14;

export interface Weight {
  key: string;
  weight: number;
  samples: number;
}

export interface DayPlan {
  order: Theme[];
  /** rotation = exactly what it was without learning. */
  mode: "rotation" | "proven" | "explore";
  hookStyle: HookStyle | null;
}

/** 0..1, fixed for a seed. */
export const roll = (seed: string) => createHash("sha256").update(seed).digest().readUInt32BE(0) / 2 ** 32;

/** Known keys only, numbers forced into range. */
function clean(rows: readonly Weight[], keys: readonly string[]): Map<string, Weight> {
  const out = new Map<string, Weight>();
  for (const r of rows) {
    if (!keys.includes(r.key) || !Number.isFinite(r.weight)) continue;
    out.set(r.key, { key: r.key, weight: Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, r.weight)), samples: Number.isInteger(r.samples) && r.samples > 0 ? r.samples : 0 });
  }
  return out;
}

const proven = (w: Weight | undefined) => !!w && w.samples >= MIN_SAMPLES && w.weight > WINNER;

/** Weighted random order, fixed for a seed (heavier first, more often). */
const shuffle = (ws: readonly Weight[], seed: string) =>
  ws.map((w) => ({ key: w.key, r: Math.max(roll(`${seed}:${w.key}`), 1e-9) ** (1 / w.weight) })).sort((a, b) => b.r - a.r).map((x) => x.key);

export function planOrder(o: { last: string | null; slotId: string; at: Date; weights: readonly Weight[]; used: readonly { theme: string; at: string }[]; themes?: readonly Theme[] }): Pick<DayPlan, "order" | "mode"> {
  const themes = o.themes ?? THEMES;
  const base = themeOrder(o.last, themes);
  const w = clean(o.weights, themes.map((t) => t.id));
  if (![...w.values()].some(proven)) return { order: base, mode: "rotation" };
  const daysSince = (id: string) => {
    const times = o.used.filter((u) => u.theme === id).map((u) => Date.parse(u.at)).filter(Number.isFinite);
    return times.length ? (o.at.getTime() - Math.max(...times)) / DAY : Infinity;
  };
  const front = (ids: string[]) => [...ids.map((id) => base.find((t) => t.id === id)!), ...base.filter((t) => !ids.includes(t.id))];

  if (roll(o.slotId) < EXPLOIT_SHARE) {
    const free = base.filter((t) => proven(w.get(t.id)) && daysSince(t.id) > REST_DAYS + 0.5).map((t) => w.get(t.id)!);
    return free.length ? { order: front(shuffle(free, o.slotId)), mode: "proven" } : { order: base, mode: "rotation" };
  }
  const overdue = (id: string) => Math.max(0, daysSince(id) - OVERDUE_DAYS);
  const cmp = (a: number, b: number) => (a === b ? 0 : a - b);
  const order = base
    .map((t, i) => ({ t, i, late: overdue(t.id), n: w.get(t.id)?.samples ?? 0 }))
    .sort((a, b) => cmp(b.late, a.late) || a.n - b.n || a.i - b.i)
    .map((x) => x.t);
  return { order, mode: "explore" };
}

/** A proven hook style on about 70% of days, otherwise null (hooks rotate as before). */
export function planHook(slotId: string, weights: readonly Weight[]): HookStyle | null {
  if (roll(`hook:${slotId}`) >= EXPLOIT_SHARE) return null;
  const good = [...clean(weights, HOOK_STYLES).values()].filter(proven);
  const s = good.length ? shuffle(good, `hook:${slotId}`)[0] : null;
  return isHookStyle(s) ? s : null;
}

/** The daily carousel's theme order and hook style. Never throws. */
export async function planDaily(db: Db, slot: { id: string; at: Date }, last: string | null, o: { cfg?: () => LearningConfig; log?: (...a: unknown[]) => void } = {}): Promise<DayPlan> {
  const plain: DayPlan = { order: themeOrder(last), mode: "rotation", hookStyle: null };
  try {
    if ((o.cfg ?? learningConfig)().learning !== "on") return plain;
    const rows = await db.all<Weight & { dim: string }>("SELECT dim, key, weight, samples FROM learn_weights WHERE day = (SELECT MAX(day) FROM learn_weights) AND day >= ?", [
      new Date(slot.at.getTime() - STALE_DAYS * DAY).toISOString().slice(0, 10),
    ]);
    if (!rows.length) return plain;
    const used = await db.all<{ theme: string; at: string }>(
      `SELECT COALESCE(json_extract(meta, '$.theme'), 'trending') AS theme, slot_at AS at FROM social_posts
        WHERE kind = 'daily' AND status IN ('generated', 'pushed', 'published') AND slot_at < ? AND slot_at >= ?`,
      [slot.at.toISOString(), new Date(slot.at.getTime() - 180 * DAY).toISOString()],
    );
    const p = planOrder({ last, slotId: slot.id, at: slot.at, weights: rows.filter((r) => r.dim === "theme"), used });
    return { ...p, hookStyle: planHook(slot.id, rows.filter((r) => r.dim === "hook")) };
  } catch (e) {
    o.log?.(`learned weights not used, plain rotation: ${(e as Error).message}`);
    return plain;
  }
}
