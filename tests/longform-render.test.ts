/**
 * The whole render on a tiny fixture: real Remotion, real ffmpeg, a few seconds long. Skipped where
 * ffmpeg isn't installed; longform.yml runs it before every real render. The result (a few MB) stays
 * in the system's temp folder, or goes to LONGFORM_KEEP to look at.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { buildVideo } from "@/lib/longform/build";
import { chunkOptions, concatList, double, doubleArgs, joinArgs, joinParts, needsHalf, probe, probeErrors, projectedMinutes, RENDER_BUDGET_MIN, type Probe } from "@/lib/longform/render";
import { LONGFORM } from "@/lib/longform/config";
import type { Cue } from "@/lib/longform/lipsync";
import { sizeOf } from "@/lib/longform/motion/props";
import { evenTimings, facts, makeScript, price } from "./longform-fixture";

const has = (c: string) => spawnSync(c, ["-version"], { stdio: "ignore" }).status === 0;

/** A quiet tone as 24 kHz mono WAV. */
function tone(seconds: number): Buffer {
  const n = Math.round(seconds * 24_000);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24_000, 24);
  b.writeUInt32LE(48_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin((i / 24_000) * 2 * Math.PI * 220)), 44 + i * 2);
  return b;
}

const cuesFor = (seconds: number): Cue[] => [..."XABCDEFGH"].map((value, i) => ({ start: (seconds * i) / 9, end: (seconds * (i + 1)) / 9, value }));

describe.skipIf(!has("ffmpeg") || !has("ffprobe"))("render (needs ffmpeg)", () => {
  it("makes a 1080p video, a vertical teaser and a thumbnail that pass the checks", { timeout: 240_000 }, async () => {
    const dir = process.env.LONGFORM_KEEP || mkdtempSync(join(tmpdir(), "longform-"));
    const tools = ["Notion", "Slack", "Figma"];
    const full = await makeScript("alternatives", Array.from({ length: 7 }, (_, i) => facts(i + 1, i < 3 ? { price: price(tools[i], 10 + 2 * i), replaces: { tool: tools[i], quote: `alternative to ${tools[i]}` } } : {})));
    expect(full.total).toBe((10 + 12 + 14) * 12);
    // Intro, one chapter, recap and call to action: every kind of scene.
    const segs = [full.segments[0], full.segments[1], full.segments[8], full.segments[9]];
    const script = { ...full, segments: segs.map((s) => ({ ...s, lines: s.kind === "chapter" ? [...s.lines.slice(0, 4), ...s.lines.slice(-3)] : s.lines.slice(0, 2) })) };
    const video = evenTimings(script.segments.flatMap((s) => s.lines).length, 0.5);
    const teaser = evenTimings(script.teaser.length, 0.5);
    const voiceDir = join(dir, "voice");
    mkdirSync(voiceDir, { recursive: true });
    writeFileSync(join(voiceDir, "video.wav"), tone(video.total));
    writeFileSync(join(voiceDir, "teaser.wav"), tone(teaser.total));
    const shot = join(dir, "shot.png");
    await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#0d1117" } })
      .png()
      .toFile(shot);
    const readme = { file: shot, width: 886, height: 498, blocks: [{ x: 24, y: 200, w: 838, h: 48, text: full.segments[1].lines[2].quote! }] };
    const b = await buildVideo({
      script,
      video: { timings: video, cues: cuesFor(video.total) },
      teaser: { timings: teaser, cues: cuesFor(teaser.total) },
      voiceDir,
      shots: full.repos.map((_, i) => (i < 2 ? [shot] : [])),
      readmes: full.repos.map((_, i) => (i ? null : readme)),
      avatars: {},
      pronounce: LONGFORM.pronounce,
      handle: "gitrepos_si",
      dir,
      // Leaves room for the other tests that run now.
      concurrency: 1,
    });
    expect(b.video).toMatchObject({ width: 1920, height: 1080, fps: 30, audio: true });
    expect(b.teaser).toMatchObject({ width: 1080, height: 1920, fps: 30, audio: true });
    expect(await sharp(readFileSync(join(dir, "thumb.jpg"))).metadata()).toMatchObject({ width: 1280, height: 720, format: "jpeg" });
    expect(existsSync(join(dir, "clips"))).toBe(false);
  });

  // The job works in ".data/longform", a relative folder: ffmpeg looked for the clips inside it twice.
  it("doubles a half-rate part and joins parts from a relative folder, from any working directory", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "longform-it's-"));
    const dir = relative(process.cwd(), root);
    expect(isAbsolute(dir)).toBe(false);
    writeFileSync(join(root, "v.wav"), tone(2));
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=320x180:r=15:d=1", "-pix_fmt", "yuv420p", join(root, "half.mp4")]);
    for (const n of ["a", "b"]) await double(join(dir, "half.mp4"), 30, join(dir, `${n}.mp4`));
    await joinParts([join(dir, "a.mp4"), join(dir, "b.mp4")], join(dir, "v.wav"), join(dir, "list.txt"), join(dir, "out.mp4"));
    const p = await probe(join(root, "out.mp4"));
    expect(p).toMatchObject({ width: 320, height: 180, fps: 30, audio: true });
    expect(p.seconds).toBeCloseTo(2, 0);
    // The same list again, with ffmpeg started somewhere else.
    execFileSync("ffmpeg", joinArgs(join(root, "list.txt"), join(root, "v.wav"), join(root, "again.mp4")), { cwd: mkdtempSync(join(tmpdir(), "elsewhere-")) });
    expect((await probe(join(root, "again.mp4"))).seconds).toBeCloseTo(2, 0);
  });
});

describe("render settings", () => {
  const size = { width: 1920, height: 1080 };
  it("parts: exact frames, no sound, encoded alike, no licence key", () => {
    const o = chunkOptions({ from: 30, to: 90, tool: true }, false);
    expect(o).toMatchObject({ codec: "h264", muted: true, frameRange: [30, 89], crf: 20, x264Preset: "veryfast", pixelFormat: "yuv420p", colorSpace: "bt709", imageFormat: "jpeg", concurrency: 4 });
    expect(o).not.toHaveProperty("everyNthFrame");
    expect(JSON.stringify(o)).not.toMatch(/licen[cs]e/i);
    expect(sizeOf({ tall: false })).toEqual(size);
    expect(sizeOf({ tall: true })).toEqual({ width: 1080, height: 1920 });
  });
  it("half the frame rate only when the render would take over 45 minutes", () => {
    const all = 12 * 60 * 30;
    expect(RENDER_BUDGET_MIN).toBe(45);
    expect(projectedMinutes(100, 1000, all - 1000)).toBeCloseTo(36);
    expect(needsHalf(100, 1000, all - 1000)).toBe(false);
    expect(needsHalf(130, 1000, all - 1000)).toBe(true);
    // Too early to tell.
    expect(needsHalf(130, 200, all - 200)).toBe(false);
    expect(chunkOptions({ from: 0, to: 60, tool: true }, true)).toMatchObject({ everyNthFrame: 2 });
    expect(doubleArgs("a.mp4", 60, "b.mp4").join(" ")).toMatch(/fps=30.*-frames:v 60 .*-r 30 .*-video_track_timescale 15360/);
  });
  it("joins without encoding the picture again and levels the voice", () => {
    const a = joinArgs("l.txt", "v.wav", "o.mp4").join(" ");
    expect(a).toContain("-c:v copy");
    expect(a).toContain("loudnorm=I=-14");
  });
  it("lists clips by absolute path", () => {
    expect(concatList([".data/longform/clips/v000.mp4", "/x/it's.mp4"])).toBe(`file '${join(process.cwd(), ".data/longform/clips/v000.mp4")}'\nfile '/x/it'\\''s.mp4'`);
    expect(joinArgs("l.txt", "v.wav", "o.mp4").join(" ")).toContain("-f concat -safe 0 -i l.txt");
  });
  it("checks size, length, sound and file size", () => {
    const ok: Probe = { width: 1920, height: 1080, fps: 30, seconds: 600.2, bytes: 5e6, audio: true, loudness: -14.2 };
    const want = { ...size, seconds: 600, maxBytes: 1e7 };
    expect(probeErrors(ok, want)).toEqual([]);
    expect(probeErrors({ ...ok, seconds: 580 }, want)[0]).toContain("580.0 s");
    expect(probeErrors({ ...ok, audio: false }, want)).toEqual(["it has no sound"]);
    expect(probeErrors({ ...ok, loudness: -40 }, want)[0]).toContain("loudness");
    expect(probeErrors({ ...ok, bytes: 2e7, width: 1280 }, want)).toHaveLength(2);
  });
});
