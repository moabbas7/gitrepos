/** From the voice's timings to beats (what is on screen when), word timings, captions and chapters. Pure. */
import { normText } from "@/lib/launches/detect";
import { FPS } from "./fps";
import { rehookOf, speakable, type Line, type Script } from "./script";

export { FPS } from "./fps";

export interface Timings {
  total: number;
  speed?: number;
  lines: { start: number; end: number }[];
}

export interface VoiceTrack {
  name: "video" | "teaser";
  /** Seconds. */
  min: number;
  max: number;
  lines: { text: string; pause: number }[];
}

export const TEASER_SEC = { min: 30, max: 45 } as const;
/** A sample is read at the normal pace, whatever its length. */
export const SAMPLE_SEC = { min: 30, max: 240 } as const;
/** The claim has to be out, and the intro over, by then. YouTube shows no chapter under 10 s. */
export const CLAIM_MAX_SEC = 5.5;
export const INTRO_SEC = { min: 10, max: 20 } as const;

/** What jobs/longform/voice.py reads. */
export function voiceInput(s: Script, cfg: { voice: string; minutes: { min: number; max: number }; pronounce: Record<string, string> }, sample = false): { voice: string; tracks: VoiceTrack[] } {
  const say = (l: Line, pause: number) => ({ text: speakable(l.text, cfg.pronounce), pause });
  const video = s.segments.flatMap((seg) => seg.lines.map((l, i) => say(l, i === seg.lines.length - 1 ? 0.95 : l.show === "chapter" ? 0.55 : 0.35)));
  if (sample) return { voice: cfg.voice, tracks: [{ name: "video", ...SAMPLE_SEC, lines: video }] };
  return {
    voice: cfg.voice,
    tracks: [
      { name: "video", min: cfg.minutes.min * 60, max: cfg.minutes.max * 60, lines: video },
      { name: "teaser", ...TEASER_SEC, lines: s.teaser.map((l, i) => say(l, i === s.teaser.length - 1 ? 0.8 : 0.3)) },
    ],
  };
}

/** Problems with the voice's output (empty = OK). */
export function timingErrors(t: Timings, track: VoiceTrack): string[] {
  const e: string[] = [];
  if (t.lines.length !== track.lines.length) e.push(`${t.lines.length} timings for ${track.lines.length} lines`);
  if (!(t.total >= track.min && t.total <= track.max)) e.push(`${track.name} is ${Math.round(t.total)} s (${track.min}–${track.max} allowed)`);
  if (t.lines.some((l, i) => !(l.end > l.start) || (i > 0 && l.start < t.lines[i - 1].end - 0.001))) e.push("timings overlap");
  return e;
}

/** The hook as it is really spoken (empty = OK). */
export function introErrors(s: Pick<Script, "segments">, t: Timings): string[] {
  const e: string[] = [];
  const n = s.segments[0].lines.length;
  const claim = t.lines[0]?.end ?? Infinity;
  const intro = n < t.lines.length ? t.lines[n].start : t.total;
  if (claim > CLAIM_MAX_SEC) e.push(`the claim takes ${claim.toFixed(1)} s (at most ${CLAIM_MAX_SEC})`);
  if (intro < INTRO_SEC.min || intro > INTRO_SEC.max) e.push(`the intro is ${intro.toFixed(1)} s (${INTRO_SEC.min}–${INTRO_SEC.max} allowed)`);
  return e;
}

export const frames = (sec: number) => Math.round(sec * FPS);

/** What a beat shows. `k` counts the beats of one line. */
export type Visual =
  | { kind: "claim" | "disclaimer" | "picked" }
  | { kind: "problem" | "chapter" | "point" | "price" | "split" | "command" | "stats"; repo: number }
  | { kind: "shot"; repo: number; shot: number }
  /** The README, zoomed to the text block that backs the line. */
  | { kind: "quote"; repo: number; block: number }
  | { kind: "rehook"; target: number }
  | { kind: "recap"; at: number | null }
  | { kind: "cta"; at: number };

export interface Beat {
  visual: Visual;
  /** Index into Script.segments, and of the spoken line in the whole video. */
  segment: number;
  line: number;
  k: number;
  /** Frame numbers; `to` is not included. */
  from: number;
  to: number;
}

/** Something new is on screen at least this often. */
export const BEAT_MAX_SEC = 6;

export interface RepoPictures {
  /** Number of screenshots. */
  shots: number;
  /** Text of the README's blocks, in the README picture. */
  blocks: readonly string[];
}

/** The README block that holds a quote, or null: no match is never guessed. */
export function blockFor(quote: string | undefined, blocks: readonly string[]): number | null {
  const q = normText(quote ?? "");
  if (q.split(" ").length < 4) return null;
  const i = blocks.findIndex((b) => normText(b).includes(q));
  return i < 0 ? null : i;
}

/** Beats without a gap from the first frame to the last; a long line gets several. */
export function beats(s: Script, t: Timings, pictures: readonly RepoPictures[]): Beat[] {
  const out: Beat[] = [];
  let n = 0;
  s.segments.forEach((seg, segment) => {
    let shot = 0;
    seg.lines.forEach((l, li) => {
      const from = n === 0 ? 0 : frames(t.lines[n].start);
      const to = frames(n + 1 < t.lines.length ? t.lines[n + 1].start : t.total);
      const count = l.show === "claim" ? 1 : Math.max(1, Math.ceil((to - from) / (BEAT_MAX_SEC * FPS)));
      const repo = seg.repo ?? 0;
      const pic = pictures[repo] ?? { shots: 0, blocks: [] };
      for (let k = 0; k < count; k++) {
        let visual: Visual;
        const block = k === 0 && l.show === "repo" ? blockFor(l.quote, pic.blocks) : null;
        if (l.show === "claim" || l.show === "disclaimer" || l.show === "picked") visual = { kind: l.show };
        else if (l.show === "title") visual = { kind: "claim" };
        else if (l.show === "recap") visual = { kind: "recap", at: li ? li - 1 : null };
        else if (l.show === "cta") visual = { kind: "cta", at: li };
        else if (l.show === "rehook") visual = { kind: "rehook", target: rehookOf(s.repos).target };
        else if (l.show === "price") visual = { kind: k === count - 1 ? "split" : "price", repo };
        else if (l.show !== "repo") visual = { kind: l.show, repo };
        else if (block !== null) visual = { kind: "quote", repo, block };
        else if (pic.shots && (k % 2 === 0 || pic.shots > 1)) visual = { kind: "shot", repo, shot: shot++ % pic.shots };
        else visual = { kind: "point", repo };
        out.push({ visual, segment, line: n, k, from: from + Math.round(((to - from) * k) / count), to: from + Math.round(((to - from) * (k + 1)) / count) });
      }
      n++;
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export interface Word {
  text: string;
  /** Frame it is said at. */
  from: number;
  line: number;
}

/** Quiet stretches of at least `minSec` in 16-bit mono sound, in seconds. */
export function quietParts(pcm: Int16Array, rate: number, minSec = 0.11): { start: number; end: number }[] {
  const step = Math.round(rate / 100);
  const out: { start: number; end: number }[] = [];
  let from = -1;
  for (let i = 0; i <= pcm.length; i += step) {
    let peak = 0;
    if (i + step <= pcm.length) for (let j = i; j < i + step; j++) peak = Math.max(peak, Math.abs(pcm[j]));
    else peak = Infinity;
    if (peak < 330) {
      if (from < 0) from = i;
    } else if (from >= 0) {
      if ((i - from) / rate >= minSec) out.push({ start: from / rate, end: i / rate });
      from = -1;
    }
  }
  return out;
}

/** How long a word takes to say, roughly: letters, with numbers written out in full. */
const weight = (w: string, pronounce: Record<string, string>) =>
  2 + speakable(w, pronounce).replace(/\d/g, "00000").replace(/\b[A-Z]\b/g, "aaa").replace(/[^A-Za-z0-9]/g, "").length;

/**
 * When each word is said. The voice only gives the start and end of a line, so words share the time by
 * length, and every pause found in the sound pins the comma or full stop nearest to it.
 */
export function lineWords(text: string, at: { start: number; end: number }, quiet: readonly { start: number; end: number }[], pronounce: Record<string, string> = {}): { text: string; start: number }[] {
  const words = text.split(/\s+/).filter(Boolean);
  const ws = words.map((w) => weight(w, pronounce));
  const all = ws.reduce((a, b) => a + b, 0);
  const len = at.end - at.start;
  // [index of the first word after the stop, time that word starts, time the word before ends]
  const pins: { i: number; end: number; start: number }[] = [];
  const free = quiet.filter((q) => q.start > at.start + 0.15 && q.end < at.end - 0.1);
  let done = 0;
  words.forEach((w, i) => {
    done += ws[i];
    if (i === words.length - 1 || !/[,.;:?!]["')]?$/.test(w)) return;
    const guess = at.start + (len * done) / all;
    const last = pins.at(-1)?.start ?? at.start;
    const best = free.filter((q) => q.start > last && Math.abs((q.start + q.end) / 2 - guess) < 0.9).sort((a, b) => Math.abs(a.start - guess) - Math.abs(b.start - guess))[0];
    if (best) pins.push({ i: i + 1, end: best.start, start: best.end });
  });
  const out: { text: string; start: number }[] = [];
  let i = 0;
  let start = at.start;
  for (const p of [...pins, { i: words.length, end: at.end, start: at.end }]) {
    const sum = ws.slice(i, p.i).reduce((a, b) => a + b, 0);
    let x = start;
    for (; i < p.i; i++) {
      out.push({ text: words[i], start: x });
      x += ((p.end - start) * ws[i]) / sum;
    }
    start = p.start;
  }
  return out;
}

export const trackWords = (lines: readonly Pick<Line, "text">[], t: Timings, quiet: readonly { start: number; end: number }[], pronounce: Record<string, string>): Word[] =>
  lines.flatMap((l, line) => lineWords(l.text, t.lines[line], quiet, pronounce).map((w) => ({ text: w.text, from: frames(w.start), line })));

/** Captions on screen: a few words of one line at a time, a new page after a sentence. [first, end) word indexes. */
export function captionPages(words: readonly Word[], maxChars: number, maxWords = 6): [number, number][] {
  const out: [number, number][] = [];
  let from = 0;
  let chars = 0;
  words.forEach((w, i) => {
    const prev = words[i - 1];
    const full = i > from && (prev.line !== w.line || i - from >= maxWords || chars + 1 + w.text.length > maxChars || /[.?!]["')]?$/.test(prev.text));
    if (full) {
      out.push([from, i]);
      from = i;
      chars = 0;
    }
    chars += (chars ? 1 : 0) + w.text.length;
  });
  if (words.length) out.push([from, words.length]);
  return out;
}

/** Start of every segment in seconds. */
export function segmentStarts(s: Pick<Script, "segments">, t: Timings): number[] {
  let n = 0;
  return s.segments.map((seg) => {
    const at = n === 0 ? 0 : t.lines[n].start;
    n += seg.lines.length;
    return at;
  });
}

// ---------------------------------------------------------------------------
// Captions
// ---------------------------------------------------------------------------

const CUE_LINE = 42;

/** Text in pieces of at most two lines of 42 characters. */
export function cues(text: string): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + word.length > CUE_LINE) {
      lines.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) lines.push(cur);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 2) out.push(lines.slice(i, i + 2).join("\n"));
  return out;
}

const stamp = (sec: number) => {
  const ms = Math.round(sec * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

export function srt(s: Pick<Script, "segments">, t: Timings): string {
  const out: string[] = [];
  s.segments
    .flatMap((x) => x.lines)
    .forEach((l, i) => {
      const parts = cues(l.text);
      const { start, end } = t.lines[i];
      const all = parts.reduce((n, p) => n + p.length, 0);
      let at = start;
      for (const p of parts) {
        const to = at + ((end - start) * p.length) / all;
        out.push(`${out.length + 1}\n${stamp(at)} --> ${stamp(to)}\n${p}\n`);
        at = to;
      }
    });
  return out.join("\n");
}

/** "0:00", "10:05" */
export const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
