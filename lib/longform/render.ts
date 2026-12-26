/**
 * Render settings and ffmpeg. Remotion draws the video in parts, all encoded the same way, so joining
 * them is a plain copy; ffmpeg adds the levelled voice and checks the result. Needs ffmpeg and ffprobe
 * on the PATH; the arguments are built by pure functions (tested).
 */
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { FPS } from "./fps";

const run = promisify(execFile);
const tool = async (cmd: "ffmpeg" | "ffprobe", args: string[]) => {
  try {
    return await run(cmd, args, { maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`${cmd} failed: ${(err.stderr || err.message).trim().split("\n").slice(-4).join(" | ").slice(0, 600)}`);
  }
};

const ENCODE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS), "-g", String(FPS * 2), "-video_track_timescale", "15360", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];

/** The whole render should be done in this time on the workflow's runner (4 vCPU, no GPU). */
export const RENDER_BUDGET_MIN = 45;

/** One part of the video: Remotion draws it without sound, so parts can be joined without encoding again. */
export interface Chunk {
  /** Frame numbers; `to` is not included. */
  from: number;
  to: number;
  /** Tool segments may be drawn at half the frame rate when time is short. */
  tool: boolean;
}

/** Remotion's settings. No licence key: free for an individual, and without one nothing is reported to Remotion. */
export const chunkOptions = (c: Chunk, half: boolean, concurrency = 4) =>
  ({
    codec: "h264",
    muted: true,
    frameRange: [c.from, c.to - 1] as [number, number],
    ...(half ? { everyNthFrame: 2 } : {}),
    crf: half ? 14 : 20,
    x264Preset: "veryfast",
    pixelFormat: "yuv420p",
    colorSpace: "bt709",
    imageFormat: "jpeg",
    jpegQuality: 90,
    concurrency,
    timeoutInMilliseconds: 60_000,
    logLevel: "error",
  }) as const;

/** Every picture of a half-rate part twice, with the exact number of frames. */
export const doubleArgs = (src: string, n: number, out: string): string[] => ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vf", `fps=${FPS},tpad=stop_mode=clone:stop=2`, "-frames:v", String(n), ...ENCODE, "-an", out];

/** Minutes the render takes in all at the speed so far. */
export const projectedMinutes = (seconds: number, done: number, left: number): number => (done ? (seconds + (left * seconds) / done) / 60 : 0);

/** Short of time? Only judged after 10 seconds of video, the start is slower than the rest. */
export const needsHalf = (seconds: number, done: number, left: number): boolean => done >= 10 * FPS && projectedMinutes(seconds, done, left) > RENDER_BUDGET_MIN;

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

/** Joins the parts and adds the voice. */
export async function joinParts(parts: readonly string[], wav: string, list: string, out: string): Promise<void> {
  writeFileSync(list, concatList(parts));
  await tool("ffmpeg", joinArgs(list, wav, out));
}

export const double = (src: string, n: number, out: string) => tool("ffmpeg", doubleArgs(src, n, out));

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
