/** Building blocks of the scenes: colours, easing, type, browser frame. No blur or shadows: the runner has no GPU. */
import type { CSSProperties, ReactNode } from "react";
import { Easing, Img, interpolate, spring, staticFile } from "remotion";
import { FPS } from "../fps";
import { fit, type FitOptions } from "./fit";

export const K = "#07070B";
export const W = "#FAFAFA";
export const GRAD = "linear-gradient(90deg,#049DFF,#612BFB,#FD26FE)";
export const w = (a: number) => `rgba(250,250,250,${a})`;

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
const OUT = Easing.bezier(0.22, 1, 0.36, 1);
export const ease = (f: number, a: number, b: number, from = 0, to = 1) => interpolate(f, [a, b], [from, to], { ...clamp, easing: OUT });
export const linear = (f: number, a: number, b: number, from = 0, to = 1) => interpolate(f, [a, b], [from, to], clamp);
export const pop = (f: number, delay = 0) => spring({ frame: f - delay, fps: FPS, config: { damping: 13, stiffness: 150 } });

/** Slides up and fades in. */
export const rise = (f: number, delay = 0, by = 40): CSSProperties => {
  const p = ease(f, delay, delay + 16);
  return { opacity: p, transform: `translateY(${(1 - p) * by}px)` };
};

export const Glow = ({ strong, tall }: { strong: boolean; tall: boolean }) => (
  <Img src={staticFile(`glow-${tall ? "tall" : strong ? "strong" : "soft"}.png`)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} />
);

export const Grad = ({ children }: { children: ReactNode }) => (
  <span style={{ backgroundImage: GRAD, backgroundClip: "text", WebkitBackgroundClip: "text", color: "transparent", paddingRight: ".07em", marginRight: "-.07em" }}>{children}</span>
);

export const Eyebrow = ({ children, size = 30 }: { children: ReactNode; size?: number }) => <div style={{ fontFamily: "Mono", fontSize: size, letterSpacing: ".08em", color: w(0.5), whiteSpace: "pre" }}>{children}</div>;

/** Fitted text. Geist is set tight, as everywhere else. */
export function Text({ children, style, ...o }: { children: string; style?: CSSProperties } & Omit<FitOptions, "tracking">) {
  const tracking = o.font === "Geist" ? -0.04 : 0;
  const r = fit(children, { ...o, tracking });
  return (
    <div style={{ fontFamily: o.font, fontSize: r.size, letterSpacing: `${tracking}em`, lineHeight: o.font === "Geist" ? 1.08 : 1.35, color: W, whiteSpace: "pre", ...style }}>
      {r.lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
}

/** "$749 a year" counting up. The last value is the text itself, never a rounded one. */
export function counted(text: string, p: number): string {
  if (p >= 1) return text;
  return text.replace(/\d[\d,]*(?:\.\d+)?/, (n) => Math.floor(Number(n.replace(/,/g, "")) * p).toLocaleString("en-US"));
}

/** For every word of a marked text: is it inside [[ ]]? */
function accents(marked: string): boolean[] {
  const out: boolean[] = [];
  let inside = false;
  for (const x of marked.split(/\s+/)) {
    inside ||= x.includes("[[");
    out.push(inside);
    if (x.includes("]]")) inside = false;
  }
  return out;
}

/** A headline with [[gradient]] words; words come in one after the other, amounts count up. */
export function Headline({ marked, f, width, sizes, lines, until = 60 }: { marked: string; f: number; width: number; sizes: readonly number[]; lines: number; until?: number }) {
  const r = fit(marked.replace(/\[\[|\]\]/g, ""), { font: "Geist", sizes, width, lines, tracking: -0.045 });
  const accent = accents(marked);
  const all = accent.length;
  const starts = r.lines.map((_, i) => r.lines.slice(0, i).reduce((a, l) => a + l.split(" ").length, 0));
  return (
    <div style={{ fontFamily: "Geist", fontSize: r.size, lineHeight: 1.06, letterSpacing: "-.045em", color: W, whiteSpace: "pre", fontVariantNumeric: "tabular-nums" }}>
      {r.lines.map((l, i) => {
        // Neighbouring words of one colour share a span, so the gradient runs across them.
        const runs: { text: string; on: boolean; first: number }[] = [];
        l.split(" ").forEach((x, j) => {
          const n = starts[i] + j;
          const last = runs.at(-1);
          if (last && last.on === accent[n]) last.text += ` ${x}`;
          else runs.push({ text: x, on: accent[n], first: n });
        });
        return (
          <div key={i} style={{ display: "flex", gap: ".24em" }}>
            {runs.map((x) => (
              <span key={x.first} style={{ display: "inline-block", ...rise(f, (x.first / all) * until * 0.6) }}>
                {x.on ? <Grad>{counted(x.text, ease(f, (x.first / all) * until * 0.6, until))}</Grad> : x.text}
              </span>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function Avatar({ src, label, size }: { src: string | null; label: string; size: number }) {
  return src ? (
    <Img src={staticFile(src)} style={{ width: size, height: size, borderRadius: size * 0.26, flexShrink: 0 }} />
  ) : (
    <div style={{ width: size, height: size, borderRadius: size * 0.26, flexShrink: 0, border: `2px solid ${w(0.16)}`, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Geist", fontSize: size * 0.5, color: W }}>{(label[0] ?? "?").toUpperCase()}</div>
  );
}

/** A browser window with a gradient hairline; children move inside it. */
export function BrowserFrame({ url, width, height, bar = 66, children }: { url: string; width: number; height: number; bar?: number; children: ReactNode }) {
  return (
    <div style={{ padding: 2, borderRadius: 24, backgroundImage: GRAD, boxSizing: "border-box", width: width + 4, height: height + 4 }}>
      <div style={{ position: "relative", width, height, borderRadius: 22, overflow: "hidden", background: "#0D0D13" }}>
        <div style={{ position: "absolute", top: bar, left: 0, width, height: height - bar, overflow: "hidden" }}>{children}</div>
        <div style={{ position: "absolute", top: 0, left: 0, width, height: bar, boxSizing: "border-box", display: "flex", alignItems: "center", gap: bar * 0.18, padding: `0 ${bar * 0.4}px`, background: "#101016", borderBottom: `1px solid ${w(0.1)}` }}>
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ width: bar * 0.23, height: bar * 0.23, borderRadius: bar, background: w(0.22), flexShrink: 0 }} />
          ))}
          <div style={{ marginLeft: bar * 0.3, padding: `${bar * 0.12}px ${bar * 0.36}px`, borderRadius: bar, background: w(0.06), fontFamily: "Mono", fontSize: bar * 0.35, color: w(0.72), whiteSpace: "nowrap", overflow: "hidden" }}>{url}</div>
        </div>
      </div>
    </div>
  );
}

/** The mouse pointer; `click` from 0 to 1 draws the ring of a click. */
export const Cursor = ({ x, y, click }: { x: number; y: number; click: number }) => (
  <svg width={60} height={70} viewBox="0 0 30 35" style={{ position: "absolute", left: x, top: y, overflow: "visible" }}>
    {click > 0 && click < 1 ? <circle cx={3} cy={3} r={6 + 26 * click} fill="none" stroke="#049DFF" strokeWidth={3} opacity={1 - click} /> : null}
    <path d="M2 2 L2 27 L9 21 L14 32 L19 30 L14 19 L23 19Z" fill={W} stroke={K} strokeWidth={2} strokeLinejoin="round" />
  </svg>
);
