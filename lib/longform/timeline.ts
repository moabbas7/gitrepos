/** From the voice's timings to scenes, captions and YouTube chapters. Pure. */
import { speakable, type Line, type Script } from "./script";

export const FPS = 30;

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

/** What jobs/longform/voice.py reads. */
export function voiceInput(s: Script, cfg: { voice: string; minutes: { min: number; max: number }; pronounce: Record<string, string> }): { voice: string; tracks: VoiceTrack[] } {
  const say = (l: Line, pause: number) => ({ text: speakable(l.text, cfg.pronounce), pause });
  const video = s.segments.flatMap((seg) => seg.lines.map((l, i) => say(l, i === seg.lines.length - 1 ? 0.95 : l.show === "chapter" ? 0.55 : 0.35)));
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

export type CardSpec =
  | { kind: "title"; disclaimer: boolean }
  | { kind: "list" }
  | { kind: "chapter" | "price" | "command" | "stats"; repo: number }
  | { kind: "shot"; repo: number; shot: number }
  | { kind: "recap"; at: number | null }
  | { kind: "cta" };

export interface Scene {
  card: CardSpec;
  /** Chapter (repo index) whose name the lower third shows, or null. */
  repo: number | null;
  /** Index into Script.segments. */
  segment: number;
  /** Frame numbers; `to` is not included. */
  from: number;
  to: number;
  fadeIn: boolean;
  fadeOut: boolean;
}

const same = (a: CardSpec, b: CardSpec) => JSON.stringify(a) === JSON.stringify(b);
export const frames = (sec: number) => Math.round(sec * FPS);

/** One scene per line, held until the next line starts. `shots[i]`: how many pictures repo i has. */
export function scenes(s: Script, t: Timings, shots: readonly number[]): Scene[] {
  const out: Scene[] = [];
  let n = 0;
  s.segments.forEach((seg, si) => {
    let shot = 0;
    seg.lines.forEach((l, li) => {
      const repo = seg.repo ?? 0;
      const card: CardSpec =
        l.show === "title" || l.show === "disclaimer"
          ? { kind: "title", disclaimer: !!s.disclaimer }
          : l.show === "list" || l.show === "cta"
            ? { kind: l.show }
            : l.show === "recap"
              ? { kind: "recap", at: li ? li - 1 : null }
              : l.show === "repo"
                ? shots[repo] ? { kind: "shot", repo, shot: shot++ % shots[repo] } : { kind: "stats", repo }
                : { kind: l.show, repo };
      const from = n === 0 ? 0 : frames(t.lines[n].start);
      n++;
      const to = frames(n < t.lines.length ? t.lines[n].start : t.total);
      const prev = out[out.length - 1];
      if (prev && prev.segment === si && same(prev.card, card)) prev.to = to;
      else out.push({ card, repo: seg.repo ?? null, segment: si, from, to, fadeIn: li === 0, fadeOut: false });
    });
    out[out.length - 1].fadeOut = true;
  });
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
