/** From a script, its voice and the captured pictures to video.mp4, teaser.mp4 and thumb.jpg. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { avatarDataUri, logoDataUri } from "@/lib/social/render";
import { cardPng, overlayCard, progressBar, sceneCard, SHOT, TALL, TALL_SHOT, teaserCard, THUMB, thumbCard, WIDE, type CardAssets } from "./cards";
import { assemble, pool, probe, probeErrors, zoomFor, type Clip, type Probe } from "./render";
import type { Script } from "./script";
import { frames, scenes, type Timings } from "./timeline";

/** YouTube's limit for thumbnails, with room to spare. */
export const THUMB_MAX_BYTES = 1_900_000;
export const VIDEO_MAX_BYTES = 2_000_000_000;
/** Buffer's single-request upload limit. */
export const TEASER_MAX_BYTES = 95_000_000;

/** A picture cut to fill (screenshots) or fitted onto black (README images of another shape). */
async function picture(file: string, size: { width: number; height: number }): Promise<string> {
  const { default: sharp } = await import("sharp");
  const src = sharp(readFileSync(file));
  const m = await src.metadata();
  const ratio = (m.width ?? 1) / (m.height ?? 1);
  const close = Math.abs(ratio / (size.width / size.height) - 1) < 0.12;
  const png = await src.resize(size.width, size.height, close ? { fit: "cover", position: "top" } : { fit: "contain", background: "#0D0D13" }).flatten({ background: "#0D0D13" }).png().toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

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

export interface Built {
  video: Probe;
  teaser: Probe;
  thumbBytes: number;
  scenes: number;
}

export async function buildVideo(o: {
  script: Script;
  video: Timings;
  teaser: Timings;
  /** Voice files: <voiceDir>/video.wav and teaser.wav. */
  voiceDir: string;
  /** Picture files per repo index. */
  shots: readonly (readonly string[])[];
  avatars: Record<number, string | null>;
  handle: string;
  dir: string;
  log?: (m: string) => void;
}): Promise<Built> {
  const { script: s, dir } = o;
  const log = o.log ?? (() => {});
  const tmp = join(dir, "clips");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const base = { logo: await logoDataUri(), avatars: o.avatars, handle: o.handle };
  const wide: CardAssets = { ...base, shots: await Promise.all(o.shots.map((fs) => Promise.all(fs.map((f) => picture(f, SHOT))))) };

  // The same card (and overlay) is drawn once, however often it is shown.
  const drawn = new Map<string, Promise<string>>();
  const draw = (key: string, make: () => Promise<Buffer>) => {
    let p = drawn.get(key);
    if (!p) {
      const file = join(tmp, `card-${drawn.size}.png`);
      p = make().then((b) => (writeFileSync(file, b), file));
      drawn.set(key, p);
    }
    return p;
  };

  const list = scenes(s, o.video, o.shots.map((x) => x.length));
  const total = frames(o.video.total);
  const bar = await draw("bar", () => cardPng(progressBar(WIDE.width), { width: WIDE.width, height: 8 }));
  const clips = await pool(
    list.map((sc, i) => async (): Promise<Clip> => ({
      card: await draw(JSON.stringify(sc.card), () => cardPng(sceneCard(sc.card, s, wide), WIDE)),
      overlay: await draw(`over ${sc.segment} ${sc.repo} ${sc.card.kind === "chapter"}`, () => cardPng(overlayCard(sc, s), WIDE)),
      bar,
      from: sc.from,
      to: sc.to,
      total,
      fadeIn: sc.fadeIn,
      fadeOut: sc.fadeOut,
      zoom: zoomFor(sc),
      out: join(tmp, `v${String(i).padStart(3, "0")}.mp4`),
    })),
    2,
  );
  log(`${list.length} scenes, ${drawn.size} pictures`);
  const video = join(dir, "video.mp4");
  await assemble(clips, WIDE, join(o.voiceDir, "video.wav"), tmp, video);
  const vp = await probe(video);
  const problems = probeErrors(vp, { ...WIDE, seconds: o.video.total, maxBytes: VIDEO_MAX_BYTES }).map((e) => `video: ${e}`);

  const tall: CardAssets = { ...base, shots: await Promise.all(o.shots.slice(0, 3).map((fs) => Promise.all((fs[2] ? [fs[2]] : fs.slice(0, 1)).map((f) => picture(f, { width: TALL_SHOT.width - 4, height: TALL_SHOT.height }))))) };
  const tallBar = await draw("tall bar", () => cardPng(progressBar(TALL.width), { width: TALL.width, height: 8 }));
  const tallTotal = frames(o.teaser.total);
  const tallClips: Clip[] = [];
  for (const [i] of s.teaser.entries()) {
    tallClips.push({
      card: await draw(`teaser ${i}`, () => cardPng(teaserCard(i === s.teaser.length - 1 ? 4 : i, s, tall, o.handle), TALL)),
      overlay: null,
      bar: tallBar,
      from: i ? frames(o.teaser.lines[i].start) : 0,
      to: i < s.teaser.length - 1 ? frames(o.teaser.lines[i + 1].start) : tallTotal,
      total: tallTotal,
      fadeIn: true,
      fadeOut: false,
      zoom: 0.03,
      out: join(tmp, `t${i}.mp4`),
    });
  }
  const teaser = join(dir, "teaser.mp4");
  await assemble(tallClips, TALL, join(o.voiceDir, "teaser.wav"), tmp, teaser);
  const tp = await probe(teaser);
  problems.push(...probeErrors(tp, { ...TALL, seconds: o.teaser.total, maxBytes: TEASER_MAX_BYTES }).map((e) => `teaser: ${e}`));

  const jpg = await thumbnail(s, o.avatars);
  writeFileSync(join(dir, "thumb.jpg"), jpg);
  rmSync(tmp, { recursive: true, force: true });
  if (problems.length) throw new Error(`the render is not right: ${problems.join("; ")}`);
  return { video: vp, teaser: tp, thumbBytes: jpg.length, scenes: list.length };
}
