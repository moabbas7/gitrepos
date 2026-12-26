/**
 * The whole render on a tiny fixture: real cards, real ffmpeg, a few seconds long. Skipped where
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
import { assemble, clipArgs, concatList, joinArgs, probe, probeErrors, type Clip, type Probe } from "@/lib/longform/render";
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

describe.skipIf(!has("ffmpeg") || !has("ffprobe"))("render (needs ffmpeg)", () => {
  it("makes a 1080p video, a vertical teaser and a thumbnail that pass the checks", { timeout: 240_000 }, async () => {
    const dir = process.env.LONGFORM_KEEP || mkdtempSync(join(tmpdir(), "longform-"));
    const tools = ["Notion", "Slack", "Figma"];
    const full = await makeScript("alternatives", Array.from({ length: 7 }, (_, i) => facts(i + 1, i < 3 ? { price: price(tools[i], 10 + 2 * i), replaces: { tool: tools[i], quote: `alternative to ${tools[i]}` } } : {})));
    expect(full.total).toBe((10 + 12 + 14) * 12);
    // Intro, one chapter, recap and call to action: every kind of card.
    const segs = [full.segments[0], full.segments[1], full.segments[8], full.segments[9]];
    const script = { ...full, segments: segs.map((s) => ({ ...s, lines: s.kind === "chapter" ? [s.lines[0], ...s.lines.slice(-5)] : s.lines.slice(0, 3) })) };
    const video = evenTimings(script.segments.flatMap((s) => s.lines).length, 0.6);
    const teaser = evenTimings(script.teaser.length, 0.6);
    const voiceDir = join(dir, "voice");
    mkdirSync(voiceDir, { recursive: true });
    writeFileSync(join(voiceDir, "video.wav"), tone(video.total));
    writeFileSync(join(voiceDir, "teaser.wav"), tone(teaser.total));
    const shot = join(dir, "shot.png");
    await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#0d1117" } })
      .png()
      .toFile(shot);
    const b = await buildVideo({ script, video, teaser, voiceDir, shots: full.repos.map((_, i) => (i < 2 ? [shot] : [])), avatars: {}, handle: "gitrepos_si", dir });
    expect(b.video).toMatchObject({ width: 1920, height: 1080, fps: 30, audio: true });
    expect(b.teaser).toMatchObject({ width: 1080, height: 1920, fps: 30, audio: true });
    expect(await sharp(readFileSync(join(dir, "thumb.jpg"))).metadata()).toMatchObject({ width: 1280, height: 720, format: "jpeg" });
    expect(existsSync(join(dir, "clips"))).toBe(false);
  });

  // The job works in ".data/longform", a relative folder: ffmpeg looked for the clips inside it twice.
  it("joins clips from a relative folder, and from any working directory", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "longform-it's-"));
    const dir = relative(process.cwd(), root);
    expect(isAbsolute(dir)).toBe(false);
    const size = { width: 320, height: 180 };
    const png = (name: string, height: number) => sharp({ create: { width: 320, height, channels: 3, background: "#336699" } }).png().toFile(join(root, name));
    await Promise.all([png("card.png", 180), png("bar.png", 8)]);
    writeFileSync(join(root, "v.wav"), tone(2));
    const clips = [0, 1].map((i): Clip => ({ card: join(dir, "card.png"), overlay: null, bar: join(dir, "bar.png"), from: i * 30, to: (i + 1) * 30, total: 60, fadeIn: false, fadeOut: false, zoom: 0.02, out: join(dir, `v00${i}.mp4`) }));
    await assemble(clips, size, join(dir, "v.wav"), dir, join(dir, "out.mp4"));
    expect(await probe(join(root, "out.mp4"))).toMatchObject({ ...size, audio: true });
    // The same list again, with ffmpeg started somewhere else.
    execFileSync("ffmpeg", joinArgs(join(root, "320x180.txt"), join(root, "v.wav"), join(root, "again.mp4")), { cwd: mkdtempSync(join(tmpdir(), "elsewhere-")) });
    expect((await probe(join(root, "again.mp4"))).seconds).toBeCloseTo(2, 0);
  });
});

describe("ffmpeg arguments", () => {
  const clip = { card: "c.png", overlay: "o.png", bar: "b.png", from: 30, to: 90, total: 300, fadeIn: true, fadeOut: true, zoom: 0.05, out: "v.mp4" };
  const size = { width: 1920, height: 1080 };
  it("one clip: exact frame count, overlay, progress from the clip's place in the video, fades", () => {
    const a = clipArgs(clip, size).join(" ");
    expect(a).toContain("-frames:v 60");
    expect(a).toContain("d=60:s=1920x1080:fps=30");
    expect(a).toContain("(30+n)/300");
    expect(a).toContain("fade=t=in:st=0");
    expect(a).toContain("fade=t=out:st=1.700");
  });
  it("the first frame of the video isn't black", () => expect(clipArgs({ ...clip, from: 0 }, size).join(" ")).not.toContain("fade=t=in"));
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
