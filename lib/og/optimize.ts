/**
 * Build-time OG image compression: 1200×630 stays (the size X, Facebook, LinkedIn, Slack and
 * Discord all show as a large card) and the format stays PNG (WebP isn't reliably supported by
 * social crawlers). A palette PNG at quality 90 is visually identical for these flat dark
 * templates and about 55–60% smaller. Never throws: on any problem the original PNG is kept.
 */
export async function optimizePng(png: Buffer): Promise<Buffer> {
  try {
    const { default: sharp } = await import("sharp");
    const out = await sharp(png).png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }).toBuffer();
    return out.length < png.length ? out : png;
  } catch {
    return png;
  }
}
