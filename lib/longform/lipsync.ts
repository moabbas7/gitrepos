/** From Rhubarb Lip Sync's mouth cues to one mouth per frame, and seeded blinks. Pure. */
import { FPS } from "./fps";

/** Rhubarb's shapes: A–F, the extended G, H, and X for silence. */
export const MOUTHS = ["A", "B", "C", "D", "E", "F", "G", "H", "X"] as const;
export type Mouth = (typeof MOUTHS)[number];

export interface Cue {
  start: number;
  end: number;
  value: string;
}

/** Problems with Rhubarb's answer (empty = OK). */
export function cueErrors(cues: readonly Cue[] | undefined, seconds: number): string[] {
  if (!cues?.length) return ["Rhubarb found no mouth cues"];
  const e: string[] = [];
  const odd = cues.find((c) => !(MOUTHS as readonly string[]).includes(c.value));
  if (odd) e.push(`unknown mouth shape "${odd.value}"`);
  if (cues.some((c, i) => !(c.end >= c.start) || (i > 0 && c.start < cues[i - 1].end - 0.005))) e.push("mouth cues overlap");
  if (Math.abs(cues.at(-1)!.end - seconds) > 0.5) e.push(`mouth cues end at ${cues.at(-1)!.end.toFixed(1)} s, the voice at ${seconds.toFixed(1)} s`);
  if (cues.every((c) => c.value === "X")) e.push("the mouth never moves");
  return e;
}

/** One letter per frame, taken in the middle of the frame. Where no cue is, the mouth is at rest. */
export function mouthTrack(cues: readonly Cue[], total: number): string {
  let i = 0;
  let out = "";
  for (let f = 0; f < total; f++) {
    const t = (f + 0.5) / FPS;
    while (i < cues.length && cues[i].end <= t) i++;
    out += i < cues.length && cues[i].start <= t ? cues[i].value : "X";
  }
  return out;
}

/** Repeatable random numbers from 0 to 1. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Frames in the middle of a blink, 2 to 6 s apart. The same seed always blinks at the same frames. */
export function blinks(total: number, seed: number): number[] {
  const rnd = seeded(seed);
  const out: number[] = [];
  for (let f = Math.round((1 + 2 * rnd()) * FPS); f < total; f += Math.round((2 + 4 * rnd()) * FPS)) out.push(f);
  return out;
}

/** How far the eyes are open at a frame: 1 open, 0 closed. */
export function eyesAt(frame: number, at: readonly number[]): number {
  const d = Math.min(...at.map((b) => Math.abs(b - frame)), 99);
  return d < 2 ? 0 : d < 3 ? 0.45 : 1;
}
