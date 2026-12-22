/**
 * Renders a carousel to PNG buffers: cover, one slide per repo, CTA. Uses next/og like the OG
 * images, with the bundled fonts only (text is reduced to renderable characters beforehand).
 * Every slide is checked to be exactly 1080×1350 before it is returned.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { socialFonts } from "@/lib/og/fonts";
import { CoverSlide, CtaSlide, RepoSlide, SLIDE_SIZE, type SlideAssets } from "./slides";
import type { PostCopy, PostKind, SocialRepo } from "./types";

export interface CarouselInput {
  kind: PostKind;
  eyebrow: string;
  sub: string;
  repos: readonly SocialRepo[];
  copy: PostCopy;
  handle: string;
  price: string;
  site: string;
  /** Theme posts: top-right label on the repo slides, and the cover disclaimer. */
  label?: string;
  disclaimer?: string | null;
}

let logoUri: string | null = null;
/** brand/logo.png scaled down once (the source is 1254 px). */
export async function logoDataUri(): Promise<string> {
  if (logoUri) return logoUri;
  const src = readFileSync(join(process.cwd(), "brand/logo.png"));
  const { default: sharp } = await import("sharp");
  const png = await sharp(src).resize(128, 128).png().toBuffer();
  logoUri = `data:image/png;base64,${png.toString("base64")}`;
  return logoUri;
}

/**
 * GitHub avatar as a PNG data URI (248 px for 124 px slots), or null on any problem: the slide
 * then shows a monogram. Only avatars.githubusercontent.com is fetched.
 */
export async function avatarDataUri(url: string | null, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<string | null> {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.hostname !== "avatars.githubusercontent.com") return null;
    u.searchParams.set("s", "248");
    const res = await fetchImpl(u.toString(), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const { default: sharp } = await import("sharp");
    const png = await sharp(Buffer.from(await res.arrayBuffer())).resize(248, 248, { fit: "cover" }).png().toBuffer();
    return `data:image/png;base64,${png.toString("base64")}`;
  } catch {
    return null;
  }
}

export async function loadAssets(repos: readonly SocialRepo[], fetchImpl?: typeof fetch): Promise<SlideAssets> {
  const avatars: Record<number, string | null> = {};
  await Promise.all(repos.map(async (r) => (avatars[r.id] = await avatarDataUri(r.avatarUrl, fetchImpl))));
  return { logo: await logoDataUri(), avatars };
}

export async function toPng(el: React.ReactElement, size: { width: number; height: number } = SLIDE_SIZE): Promise<Buffer> {
  const res = new ImageResponse(el, { ...size, fonts: socialFonts() });
  const png = Buffer.from(await res.arrayBuffer());
  const { default: sharp } = await import("sharp");
  const meta = await sharp(png).metadata();
  if (meta.width !== size.width || meta.height !== size.height) {
    throw new Error(`slide is ${meta.width}×${meta.height}, expected ${size.width}×${size.height}`);
  }
  // Lossless recompression only (gradients must not band).
  return sharp(png).png({ compressionLevel: 9, effort: 10 }).toBuffer();
}

export async function renderCarousel(input: CarouselInput, assets: SlideAssets): Promise<Buffer[]> {
  const total = input.repos.length + 2;
  const slides: React.ReactElement[] = [
    <CoverSlide key="cover" p={{ eyebrow: input.eyebrow, headline: input.copy.headline, sub: input.sub, repos: input.repos, disclaimer: input.disclaimer }} a={assets} handle={input.handle} total={total} />,
    ...input.repos.map((repo, i) => (
      <RepoSlide key={repo.id} p={{ rank: i + 1, kind: input.kind, repo, copy: input.copy.repos[i], label: input.label }} a={assets} handle={input.handle} index={i + 1} total={total} />
    )),
    <CtaSlide key="cta" p={{ price: input.price, site: input.site }} a={assets} handle={input.handle} index={total - 1} total={total} />,
  ];
  const out: Buffer[] = [];
  for (const s of slides) out.push(await toPng(s));
  return out;
}
