/** Media for TikTok: slides as JPG (Buffer doesn't document PNG for TikTok photos), with its own last slide. */
import { priceLabel } from "@/lib/promote/currency";
import { SITE_URL } from "@/lib/site";
import { SOCIAL } from "@/lib/social/config";
import { logoDataUri, toPng } from "@/lib/social/render";
import { CtaSlide } from "@/lib/social/slides";
import { LINKS_URL } from "./copy";

/** At most `max` slides: the cover, the first ones after it (they are in rank order) and the last (CTA). */
export function selectSlides<T>(slides: readonly T[], max: number): T[] {
  return slides.length <= max ? [...slides] : [...slides.slice(0, max - 1), slides[slides.length - 1]];
}

/** The CTA slide without "Comment LINK": it points to /latest. */
export async function tiktokCta(o: { launch: boolean; total: number }): Promise<Buffer> {
  return toPng(
    <CtaSlide
      p={{ price: priceLabel("story", "GBP"), site: SITE_URL, eyebrow: o.launch ? "THAT'S THE LAUNCH" : undefined, links: LINKS_URL }}
      a={{ logo: await logoDataUri(), avatars: {} }}
      handle={SOCIAL.handle}
      index={o.total - 1}
      total={o.total}
    />,
  );
}

export async function toJpg(png: Buffer): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  return sharp(png).flatten({ background: "#09090b" }).jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toBuffer();
}

/** Instagram's slides -> TikTok's: last slide replaced, at most `max`, all JPG. */
export async function tiktokSlides(pngs: readonly Buffer[], o: { launch: boolean; max: number }): Promise<Buffer[]> {
  if (pngs.length < 2) throw new Error(`a carousel needs at least 2 slides, got ${pngs.length}`);
  const own = [...pngs.slice(0, -1), await tiktokCta({ launch: o.launch, total: pngs.length })];
  return Promise.all(selectSlides(own, o.max).map(toJpg));
}
