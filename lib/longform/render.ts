/**
 * ffmpeg assembly. Every scene becomes its own clip (picture with a slow zoom, overlay, moving
 * progress bar, fades), all encoded the same way, so joining them is a plain copy. Needs ffmpeg and
 * ffprobe on the PATH; the arguments are built by pure functions (tested).
 */
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { FPS, type Scene } from "./timeline";

const run = promisify(execFile);
const tool = async (cmd: "ffmpeg" | "ffprobe", args: string[]) => {
  try {
    return await run(cmd, args, { maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`${cmd} failed: ${(err.stderr || err.message).trim().split("\n").slice(-4).join(" | ").slice(0, 600)}`);
  }
};

export interface Clip {
  /** Pictures on disk. */
  card: string;
  overlay: string | null;
  bar: string;
  /** Frames, within the whole video. */
  from: number;
  to: number;
  total: number;
  fadeIn: boolean;
  fadeOut: boolean;
  /** Zoom towards the picture (screenshots) or barely (text). */
  zoom: number;
  out: string;
}

const FADE = 0.3;
const ENCODE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS), "-g", String(FPS * 2), "-video_track_timescale", "15360", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];

/** Twice the size before zooming: zoompan moves in whole pixels, which would jitter at 1×. */
export function clipArgs(c: Clip, size: { width: number; height: number }): string[] {
  const n = c.to - c.from;
  const { width: W, height: H } = size;
  const len = n / FPS;
  const steps = [
    `[0:v]scale=${W * 2}:${H * 2}:flags=bicubic,zoompan=z='1+${c.zoom}*on/${n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${n}:s=${W}x${H}:fps=${FPS}[z]`,
    ...(c.overlay ? ["[z][2:v]overlay=0:0:shortest=0[o]"] : []),
    `${c.overlay ? "[o]" : "[z]"}[1:v]overlay=x='-w+w*(${c.from}+n)/${c.total}':y=H-h:eval=frame:shortest=0[p]`,
    `[p]${[...(c.fadeIn && c.from > 0 ? [`fade=t=in:st=0:d=${FADE}`] : []), ...(c.fadeOut && len > 2 * FADE ? [`fade=t=out:st=${(len - FADE).toFixed(3)}:d=${FADE}`] : []), "format=yuv420p"].join(",")}[v]`,
  ];
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", c.card, "-i", c.bar, ...(c.overlay ? ["-i", c.overlay] : []), "-filter_complex", steps.join(";"), "-map", "[v]", "-frames:v", String(n), ...ENCODE, "-threads", "2", c.out];
}

/** Voice levelled to -14 LUFS, YouTube's own playback level. */
export const joinArgs = (list: string, wav: string, out: string): string[] => [
  "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-i", wav,
  "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-af", "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000", "-ac", "2", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out,
];

/** The clips to join. Absolute paths: ffmpeg reads relative ones from the list's own folder. */
export const concatList = (files: readonly string[]): string => files.map((f) => `file '${resolve(f).replace(/'/g, "'\\''")}'`).join("\n");

/** Runs `n` jobs at a time. */
export async function pool<T>(jobs: readonly (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]();
      }
    }),
  );
  return out;
}

export async function assemble(clips: readonly Clip[], size: { width: number; height: number }, wav: string, dir: string, out: string, parallel = 3): Promise<void> {
  await pool(clips.map((c) => () => tool("ffmpeg", clipArgs(c, size))), parallel);
  const list = join(dir, `${size.width}x${size.height}.txt`);
  writeFileSync(list, concatList(clips.map((c) => c.out)));
  await tool("ffmpeg", joinArgs(list, wav, out));
}

export interface Probe {
  width: number;
  height: number;
  fps: number;
  seconds: number;
  bytes: number;
  audio: boolean;
  /** Integrated loudness, LUFS. */
  loudness: number | null;
}

export async function probe(file: string): Promise<Probe> {
  const { stdout } = await tool("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height,avg_frame_rate:format=duration,size", "-of", "json", file]);
  const j = JSON.parse(stdout) as { streams: { codec_type: string; width?: number; height?: number; avg_frame_rate?: string }[]; format: { duration: string; size: string } };
  const v = j.streams.find((s) => s.codec_type === "video");
  const [a, b] = (v?.avg_frame_rate ?? "0/1").split("/").map(Number);
  const audio = j.streams.some((s) => s.codec_type === "audio");
  const level = audio ? await tool("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128", "-f", "null", "-"]) : null;
  const lufs = level ? [...level.stderr.matchAll(/\bI:\s+(-?[\d.]+) LUFS/g)].pop()?.[1] : undefined;
  return { width: v?.width ?? 0, height: v?.height ?? 0, fps: b ? a / b : 0, seconds: Number(j.format.duration), bytes: Number(j.format.size), audio, loudness: lufs === undefined ? null : Number(lufs) };
}

/** Problems with a finished file (empty = OK). */
export function probeErrors(p: Probe, want: { width: number; height: number; seconds: number; maxBytes: number }): string[] {
  const e: string[] = [];
  if (p.width !== want.width || p.height !== want.height) e.push(`it is ${p.width}×${p.height}, not ${want.width}×${want.height}`);
  if (Math.abs(p.fps - FPS) > 0.05) e.push(`it has ${p.fps.toFixed(2)} fps, not ${FPS}`);
  if (Math.abs(p.seconds - want.seconds) > 1) e.push(`it is ${p.seconds.toFixed(1)} s, but the voice is ${want.seconds.toFixed(1)} s`);
  if (!p.audio) e.push("it has no sound");
  else if (p.loudness === null || p.loudness < -20 || p.loudness > -10) e.push(`its loudness is ${p.loudness ?? "unknown"} LUFS (about -14 expected)`);
  if (p.bytes > want.maxBytes) e.push(`it is ${Math.round(p.bytes / 1e6)} MB (at most ${Math.round(want.maxBytes / 1e6)} MB)`);
  return e;
}

export const zoomFor = (sc: Pick<Scene, "card">) => (sc.card.kind === "shot" ? 0.05 : 0.02);
