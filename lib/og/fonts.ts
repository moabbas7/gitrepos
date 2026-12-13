/**
 * Bundled Latin fonts for build-time image rendering (satori via next/og): OG images and the
 * Instagram carousel slides. Read from @fontsource, so rendering never downloads fonts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ImageFont {
  name: string;
  data: Buffer;
  weight: 400 | 500 | 600 | 700;
  style: "normal";
}

const file = (p: string) => readFileSync(join("node_modules/@fontsource", p));

let og: ImageFont[] | null = null;
/** The OG image set. Unchanged since v5 of the OG templates, so cached images stay valid. */
export function ogFonts(): ImageFont[] {
  og ??= [
    { name: "Geist", data: file("geist/files/geist-latin-400-normal.woff"), weight: 400, style: "normal" },
    { name: "Geist", data: file("geist/files/geist-latin-600-normal.woff"), weight: 600, style: "normal" },
    { name: "JetBrains Mono", data: file("jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff"), weight: 500, style: "normal" },
  ];
  return og;
}

let social: ImageFont[] | null = null;
/** The carousel set: Geist display, Inter body, JetBrains Mono for names and numbers (DESIGN.md §3). */
export function socialFonts(): ImageFont[] {
  social ??= [
    ...ogFonts(),
    { name: "Inter", data: file("inter/files/inter-latin-400-normal.woff"), weight: 400, style: "normal" },
    { name: "Inter", data: file("inter/files/inter-latin-500-normal.woff"), weight: 500, style: "normal" },
  ];
  return social;
}
