/** The whole picture of one frame: scene, chapter wipe, cat, captions, progress. */
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { eyesAt, type Mouth } from "../lipsync";
import type { Beat, Visual } from "../timeline";
import { Mascot, type Gesture } from "./mascot";
import type { MotionProps } from "./props";
import { Scene } from "./scenes";
import { ease, Glow, Grad, GRAD, K, linear, pop, w, W } from "./ui";

type Kind = Visual["kind"];
const BIG: readonly Kind[] = ["claim", "disclaimer", "problem", "chapter", "point", "rehook", "cta"];
/** These show the spoken words themselves. */
const OWN_WORDS: readonly Kind[] = ["claim", "disclaimer", "problem"];

/** Where the cat stands: large next to a card, small in the corner next to a page. */
export function place(kind: Kind, tall: boolean): { size: number; right: number; bottom: number } {
  if (tall) return { size: 420, right: 330, bottom: 225 };
  if (BIG.includes(kind)) return { size: 620, right: 40, bottom: -20 };
  if (kind === "picked" || kind === "recap") return { size: 470, right: 20, bottom: 20 };
  return { size: 320, right: 14, bottom: 26 };
}

export function gestureAt(v: Visual, f: number): Gesture {
  switch (v.kind) {
    case "claim":
      return f > 62 ? "surprised" : "point";
    case "split":
      return f > 46 && f < 130 ? "surprised" : "rest";
    case "stats":
      return f > 30 && f < 80 ? "surprised" : "point";
    case "cta":
      return v.at === 3 ? "wave" : "point";
    case "picked":
      return f < 50 ? "wave" : "point";
    case "disclaimer":
    case "problem":
    case "price":
      return "rest";
    case "shot":
      return f > 20 && f < 90 ? "point" : "rest";
    default:
      return "point";
  }
}

/** The beat on screen at a frame. */
export function beatAt(list: readonly Beat[], frame: number): number {
  let [lo, hi] = [0, list.length - 1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid].from <= frame) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const MOVE = 14;

function Cat({ p, i, frame }: { p: MotionProps; i: number; frame: number }) {
  const beat = p.beats[i];
  const f = frame - beat.from;
  const now = place(beat.visual.kind, p.tall);
  const was = i ? place(p.beats[i - 1].visual.kind, p.tall) : now;
  const m = ease(f, 0, MOVE);
  const mix = (k: "size" | "right" | "bottom") => was[k] + (now[k] - was[k]) * m;
  const size = mix("size");
  const enter = i ? 1 : pop(frame);
  return (
    <div style={{ position: "absolute", right: mix("right"), bottom: mix("bottom") - (1 - enter) * 500 }}>
      <Mascot flip look={7} size={size} mouth={(p.mouths[frame] ?? "X") as Mouth} eyes={eyesAt(frame, p.blinks)} gesture={gestureAt(beat.visual, f)} bob={Math.sin(frame / 12) * 7 - Math.sin(Math.min(1, f / 10) * Math.PI) * 14} wave={Math.sin(frame / 4) * 9} />
    </div>
  );
}

function Captions({ p, i, frame }: { p: MotionProps; i: number; frame: number }) {
  const { kind } = p.beats[i].visual;
  if (OWN_WORDS.includes(kind)) return null;
  const page = p.pages.findLast(([a]) => p.words[a].from <= frame);
  if (!page || p.words[page[0]].line !== p.beats[i].line) return null;
  const words = p.words.slice(...page);
  const n = words.findLastIndex((x) => x.from <= frame);
  const chars = words.reduce((a, x) => a + x.text.length + 1, 0);
  const size = Math.min(56, (p.tall ? 1500 : 2050) / chars);
  // Centred under what is shown, clear of the cat.
  const room = p.tall ? 1080 : BIG.includes(kind) ? 1330 : 1600;
  return (
    <div style={{ position: "absolute", left: 0, width: room, bottom: p.tall ? 695 : 56, display: "flex", justifyContent: "center" }}>
      <div style={{ display: "flex", columnGap: size * 0.34, padding: "13px 34px 17px", borderRadius: 24, background: K, border: `1px solid ${w(0.16)}`, fontFamily: "Geist", fontSize: size, letterSpacing: "-.03em", whiteSpace: "pre" }}>
        {words.map((x, j) => (
          <span key={page[0] + j} style={{ display: "inline-block", color: j < n ? W : w(0.38), transform: j === n ? `scale(${1.07 - 0.07 * ease(frame - x.from, 0, 7)})` : undefined }}>
            {j === n ? <Grad>{x.text}</Grad> : x.text}
          </span>
        ))}
      </div>
    </div>
  );
}

export function Video(p: MotionProps) {
  const frame = useCurrentFrame();
  const i = beatAt(p.beats, frame);
  const beat = p.beats[i];
  const f = frame - beat.from;
  const prev = p.beats[i - 1] as Beat | undefined;
  // A new chapter is wiped in over the last picture of the one before.
  const wipe = prev && prev.segment !== beat.segment ? ease(f, 0, 18) : 1;
  const layer = (b: Beat, at: number) => (
    <AbsoluteFill style={{ background: K }}>
      <Glow tall={p.tall} strong={BIG.includes(b.visual.kind)} />
      <Scene p={p} beat={b} f={at} len={b.to - b.from} />
    </AbsoluteFill>
  );
  return (
    <AbsoluteFill style={{ background: K, overflow: "hidden" }}>
      {wipe < 1 && prev ? layer(prev, prev.to - prev.from) : null}
      <AbsoluteFill style={wipe < 1 ? { clipPath: `inset(0 ${(1 - wipe) * 100}% 0 0)` } : undefined}>{layer(beat, f)}</AbsoluteFill>
      {wipe < 1 ? <div style={{ position: "absolute", top: 0, bottom: 0, left: `${wipe * 100}%`, width: 14, background: "linear-gradient(#049DFF,#612BFB,#FD26FE)" }} /> : null}
      <Cat p={p} i={i} frame={frame} />
      <Captions p={p} i={i} frame={frame} />
      <div style={{ position: "absolute", left: 0, bottom: 0, height: 8, width: "100%", transformOrigin: "0 0", transform: `scaleX(${linear(frame, 0, p.total - 1)})`, backgroundImage: GRAD }} />
    </AbsoluteFill>
  );
}
