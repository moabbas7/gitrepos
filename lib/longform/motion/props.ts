/** What the Remotion composition is given: plain data, no secrets, files by their name in the public folder. */
import type { Beat, Word } from "../timeline";

export const WIDE = { width: 1920, height: 1080 } as const;
export const TALL = { width: 1080, height: 1920 } as const;

export interface Pic {
  src: string;
  width: number;
  height: number;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface MotionPrice {
  /** "Notion Plus" */
  name: string;
  month: string;
  year: string;
  from: boolean;
  annual: boolean;
  /** Host and date it was read. */
  source: string;
}
export interface MotionRepo {
  owner: string;
  name: string;
  short: string;
  avatar: string | null;
  stars: number;
  gained: number;
  language: string | null;
  licence: string | null;
  command: string | null;
  shots: Pic[];
  /** The README as one tall picture; boxes are in its own units (width × height). */
  readme: (Pic & { boxes: Box[] }) | null;
  price: MotionPrice | null;
}
export interface MotionProps extends Record<string, unknown> {
  tall: boolean;
  total: number;
  beats: Beat[];
  words: Word[];
  pages: [number, number][];
  /** One mouth shape per frame. */
  mouths: string;
  blinks: number[];
  eyebrow: string;
  /** Shown while the first line is said; [[gradient]] words. */
  claim: string;
  disclaimer: string | null;
  repos: MotionRepo[];
  logo: string;
  host: string;
  promote: string;
  handle: string;
}

export const sizeOf = (p: Pick<MotionProps, "tall">) => (p.tall ? TALL : WIDE);
