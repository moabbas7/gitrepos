/** From a script, its voice and the pictures to the props of the Remotion composition. Pure. */
import { ogSafe } from "@/lib/og/text";
import { plain } from "@/lib/social/themes";
import { blinks, mouthTrack, type Cue } from "./lipsync";
import type { MotionPrice, MotionProps, MotionRepo } from "./motion/props";
import { perYear, usd, type Price } from "./prices";
import { PROMOTE, SITE_HOST, type Script, type Segment } from "./script";
import { beats, captionPages, frames, trackWords, type Timings } from "./timeline";

const EYEBROW: Record<Script["family"], string> = { alternatives: "FREE ALTERNATIVES", best: "BEST OPEN SOURCE", trending: "TRENDING THIS WEEK", theme: "OPEN SOURCE" };

/** Files of one repo in the public folder. */
export type RepoFiles = Pick<MotionRepo, "avatar" | "shots"> & { readme: (NonNullable<MotionRepo["readme"]> & { texts: string[] }) | null };

const priceOf = (p: Price): MotionPrice => ({ name: `${p.tool} ${p.plan}`, month: usd(p.usdMonth), year: usd(perYear(p)), from: p.startsAt, annual: p.billed === "annual", source: `${new URL(p.url).host}, ${p.fetchedAt.slice(0, 10)}` });

/** The teaser as a script of its own: hook, one part per repo, where to watch. */
export function teaserScript(s: Script): Script {
  const segments = s.teaser.map((l, i): Segment => ({ id: `teaser-${i}`, kind: i === 0 ? "intro" : l.show === "repo" ? "chapter" : "cta", ...(l.show === "repo" ? { repo: i - 1 } : {}), lines: [l] }));
  return { ...s, segments, claim: s.headline };
}

export function motionProps(o: {
  script: Script;
  tall: boolean;
  timings: Timings;
  cues: readonly Cue[];
  quiet: readonly { start: number; end: number }[];
  files: readonly RepoFiles[];
  pronounce: Record<string, string>;
  logo: string;
  handle: string;
}): MotionProps {
  const { script: s, tall } = o;
  const total = frames(o.timings.total);
  const words = trackWords(s.segments.flatMap((x) => x.lines), o.timings, o.quiet, o.pronounce);
  return {
    tall,
    total,
    beats: beats(s, o.timings, o.files.map((f) => ({ shots: f.shots.length, blocks: f.readme?.texts ?? [] }))),
    words,
    pages: captionPages(words, tall ? 24 : 34),
    mouths: mouthTrack(o.cues, total),
    blinks: blinks(total, total + (tall ? 1 : 0)),
    eyebrow: EYEBROW[s.family],
    claim: s.claim,
    disclaimer: s.disclaimer,
    repos: s.repos.map((r, i) => {
      const f = o.files[i];
      return {
        owner: ogSafe(r.owner), name: ogSafe(r.name) || "?", short: ogSafe(r.short), avatar: f.avatar, stars: r.stars, gained: r.gained, language: r.language && ogSafe(r.language), licence: r.licence && ogSafe(r.licence), command: r.command, shots: f.shots,
        readme: f.readme && { src: f.readme.src, width: f.readme.width, height: f.readme.height, boxes: f.readme.boxes },
        price: r.price ? priceOf(r.price) : null,
      };
    }),
    logo: o.logo,
    host: SITE_HOST,
    promote: PROMOTE,
    handle: o.handle,
  };
}

/** The amounts a video shows, for the checks. */
export const shownAmounts = (p: MotionProps): string[] => [plain(p.claim), ...p.repos.flatMap((r) => (r.price ? [r.price.month, r.price.year] : []))].flatMap((x) => x.match(/\$\d[\d,]*(?:\.\d+)?/g) ?? []);
