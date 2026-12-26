/** From a script, its voice and the captured pictures to video.mp4, teaser.mp4 and thumb.jpg. */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { avatarDataUri, logoDataUri } from "@/lib/social/render";
import { cardPng, THUMB, thumbCard } from "./cards";
import type { Cue } from "./lipsync";
import { motionProps, teaserScript, type RepoFiles } from "./motion-data";
import { sizeOf, TALL, WIDE, type Box, type MotionProps, type Pic } from "./motion/props";
import { chunkOptions, double, joinParts, needsHalf, probe, probeErrors, type Chunk, type Probe } from "./render";
import type { Script } from "./script";
import { quietParts, type Timings } from "./timeline";

/** YouTube's limit for thumbnails, with room to spare. */
export const THUMB_MAX_BYTES = 1_900_000;
export const VIDEO_MAX_BYTES = 2_000_000_000;
/** Buffer's single-request upload limit. */
export const TEASER_MAX_BYTES = 95_000_000;

export async function loadAvatars(repos: readonly { id: number; avatarUrl: string | null }[], fetchImpl?: typeof fetch): Promise<Record<number, string | null>> {
  return Object.fromEntries(await Promise.all(repos.map(async (r) => [r.id, await avatarDataUri(r.avatarUrl, fetchImpl)] as const)));
}

export async function thumbnail(s: Script, avatars: Record<number, string | null>): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const png = await cardPng(thumbCard(s, { logo: await logoDataUri(), avatars }, s.repos), THUMB);
  const jpg = await sharp(png).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer();
  if (jpg.length > THUMB_MAX_BYTES) throw new Error(`the thumbnail is ${jpg.length} bytes`);
  return jpg;
}

/** The README of a repo page: one tall picture, and where its text blocks are (in CSS pixels). */
export interface ReadmeShot {
  file: string;
  width: number;
  height: number;
  blocks: (Box & { text: string })[];
}

export interface Track {
  timings: Timings;
  cues: readonly Cue[];
}

export interface Built {
  video: Probe;
  teaser: Probe | null;
  thumbBytes: number;
  beats: number;
  /** Frames drawn per second, over the whole render. */
  speed: number;
  minutes: number;
  /** Tool parts drawn at half the frame rate because time was short. */
  halved: number;
}

/** The samples of a 16-bit mono WAV file. */
export function readWav(file: string): { pcm: Int16Array; rate: number } {
  const b = readFileSync(file);
  for (let i = 12; i + 8 <= b.length; ) {
    const size = b.readUInt32LE(i + 4);
    if (b.toString("ascii", i, i + 4) === "data") {
      const end = Math.min(b.length, i + 8 + size);
      return { pcm: new Int16Array(new Uint8Array(b.subarray(i + 8, end - ((end - i) % 2))).buffer), rate: b.readUInt32LE(24) };
    }
    i += 8 + size + (size % 2);
  }
  throw new Error(`${file} has no sound data`);
}

/** Glows as ready pictures: gradients of this size are slow to draw for every frame without a GPU. */
async function glow(file: string, size: { width: number; height: number }, violet: number, magenta: number): Promise<void> {
  const { default: sharp } = await import("sharp");
  const { width, height } = size;
  const stops = (c: string, a: number) => [0, 0.25, 0.5, 0.75, 1].map((x) => `<stop offset="${x}" stop-color="${c}" stop-opacity="${(a * (1 - x) ** 2).toFixed(4)}"/>`).join("");
  const radial = (id: string, cx: number, cy: number, r: number, c: string, a: number) => `<radialGradient id="${id}" cx="${cx}" cy="${cy}" r="${r}">${stops(c, a)}</radialGradient>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>${radial("a", 0.92, 0, 0.8, "#612BFB", violet)}${radial("b", 0.8, 0, 0.9, "#049DFF", violet / 4)}${radial("c", 0, 1, 0.6, "#FD26FE", magenta)}</defs><rect width="100%" height="100%" fill="#07070B"/>${["a", "b", "c"].map((x) => `<rect width="100%" height="100%" fill="url(#${x})"/>`).join("")}</svg>`;
  // A little noise, or the dark gradients show steps once they are video.
  const noise = { create: { width, height, channels: 3 as const, background: "#808080", noise: { type: "gaussian" as const, mean: 128, sigma: 5 } } };
  await sharp(Buffer.from(svg)).composite([{ input: noise, blend: "soft-light" }]).png().toFile(file);
}

/** Puts everything the composition shows into its public folder. */
async function publicFiles(dir: string, s: Script, avatars: Record<number, string | null>, shots: readonly (readonly string[])[], readmes: readonly (ReadmeShot | null)[]): Promise<RepoFiles[]> {
  const { default: sharp } = await import("sharp");
  const font = (from: string, to: string) => copyFileSync(join("node_modules/@fontsource", from), join(dir, to));
  font("geist/files/geist-latin-600-normal.woff", "geist.woff");
  font("inter/files/inter-latin-500-normal.woff", "inter.woff");
  font("jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff", "mono.woff");
  await Promise.all([glow(join(dir, "glow-soft.png"), WIDE, 0.32, 0), glow(join(dir, "glow-strong.png"), WIDE, 0.6, 0.3), glow(join(dir, "glow-tall.png"), TALL, 0.6, 0.3)]);
  const dataUri = async (uri: string, name: string) => {
    await sharp(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64")).resize(300, 300, { fit: "cover" }).png().toFile(join(dir, name));
    return name;
  };
  await dataUri(await logoDataUri(), "logo.png");
  const picture = async (file: string, name: string, width: number): Promise<Pic> => {
    const i = await sharp(file).resize(width, width * 8, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#0D0D13" }).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toFile(join(dir, name));
    return { src: name, width: i.width, height: i.height };
  };
  return Promise.all(
    s.repos.map(async (r, i): Promise<RepoFiles> => {
      const uri = avatars[r.id];
      const m = readmes[i];
      return {
        avatar: uri ? await dataUri(uri, `avatar-${i}.png`) : null,
        shots: await Promise.all((shots[i] ?? []).map((f, n) => picture(f, `shot-${i}-${n}.jpg`, 1920))),
        readme: m && { src: (await picture(m.file, `readme-${i}.jpg`, 1700)).src, width: m.width, height: m.height, boxes: m.blocks.map(({ x, y, w, h }) => ({ x, y, w, h })), texts: m.blocks.map((b) => b.text) },
      };
    }),
  );
}

/** One part per segment. */
export function chunksOf(p: Pick<MotionProps, "beats">, s: Pick<Script, "segments">): Chunk[] {
  return s.segments.map((seg, i) => {
    const own = p.beats.filter((b) => b.segment === i);
    return { from: own[0].from, to: own.at(-1)!.to, tool: seg.kind === "chapter" };
  });
}

export async function buildVideo(o: {
  script: Script;
  video: Track;
  /** Null for a sample. */
  teaser: Track | null;
  /** Voice files: <voiceDir>/video.wav and teaser.wav. */
  voiceDir: string;
  /** Picture files per repo index. */
  shots: readonly (readonly string[])[];
  readmes: readonly (ReadmeShot | null)[];
  avatars: Record<number, string | null>;
  pronounce: Record<string, string>;
  handle: string;
  dir: string;
  /** Browser tabs that draw at the same time. */
  concurrency?: number;
  log?: (m: string) => void;
}): Promise<Built> {
  const { script: s, dir } = o;
  const log = o.log ?? (() => {});
  const started = Date.now();
  const tmp = resolve(dir, "clips");
  const pub = join(tmp, "public");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(pub, { recursive: true });
  const files = await publicFiles(pub, s, o.avatars, o.shots, o.readmes);

  const propsFor = (script: Script, tall: boolean, t: Track, wav: string) => {
    const { pcm, rate } = readWav(wav);
    return motionProps({ script, tall, timings: t.timings, cues: t.cues, quiet: quietParts(pcm, rate), files, pronounce: o.pronounce, logo: "logo.png", handle: o.handle });
  };
  const tracks = [{ name: "video", script: s, tall: false, track: o.video, max: VIDEO_MAX_BYTES }, ...(o.teaser ? [{ name: "teaser", script: teaserScript(s), tall: true, track: o.teaser, max: TEASER_MAX_BYTES }] : [])].map((t) => {
    const wav = join(o.voiceDir, `${t.name}.wav`);
    const props = propsFor(t.script, t.tall, t.track, wav);
    return { ...t, wav, props, chunks: chunksOf(props, t.script) };
  });

  const [{ bundle }, { ensureBrowser, openBrowser, renderMedia, selectComposition }] = await Promise.all([import("@remotion/bundler"), import("@remotion/renderer")]);
  await ensureBrowser({ logLevel: "error" });
  const serveUrl = await bundle({ entryPoint: resolve("lib/longform/motion/index.tsx"), publicDir: pub, outDir: join(tmp, "site") });
  const browser = await openBrowser("chrome", { logLevel: "error" });
  const probes: Probe[] = [];
  const problems: string[] = [];
  let left = tracks.reduce((n, t) => n + t.props.total, 0);
  const all = left;
  let halved = 0;
  let speed = 0;
  try {
    const from = Date.now();
    for (const t of tracks) {
      const composition = await selectComposition({ serveUrl, id: "longform", inputProps: t.props, puppeteerInstance: browser, logLevel: "error" });
      const parts: string[] = [];
      for (const [i, c] of t.chunks.entries()) {
        const half = c.tool && !t.tall && needsHalf((Date.now() - from) / 1000, all - left, left);
        const out = join(tmp, `${t.name}-${i}.mp4`);
        const raw = half ? join(tmp, `${t.name}-${i}-half.mp4`) : out;
        await renderMedia({ ...chunkOptions(c, half, o.concurrency), composition, serveUrl, inputProps: t.props, outputLocation: raw, puppeteerInstance: browser });
        if (half) {
          halved++;
          await double(raw, c.to - c.from, out);
        }
        parts.push(out);
        left -= c.to - c.from;
        speed = (all - left) / ((Date.now() - from) / 1000);
        log(`${t.name}, part ${i + 1} of ${t.chunks.length}: ${speed.toFixed(1)} frames a second so far${half ? ", half frame rate" : ""}`);
      }
      const file = join(dir, `${t.name}.mp4`);
      await joinParts(parts, t.wav, join(tmp, `${t.name}.txt`), file);
      const p = await probe(file);
      probes.push(p);
      problems.push(...probeErrors(p, { ...sizeOf(t.props), seconds: t.track.timings.total, maxBytes: t.max }).map((e) => `${t.name}: ${e}`));
    }
  } finally {
    await browser.close({ silent: true });
  }

  const jpg = await thumbnail(s, o.avatars);
  writeFileSync(join(dir, "thumb.jpg"), jpg);
  rmSync(tmp, { recursive: true, force: true });
  if (problems.length) throw new Error(`the render is not right: ${problems.join("; ")}`);
  return { video: probes[0], teaser: probes[1] ?? null, thumbBytes: jpg.length, beats: tracks[0].props.beats.length, speed, minutes: (Date.now() - started) / 60_000, halved };
}
