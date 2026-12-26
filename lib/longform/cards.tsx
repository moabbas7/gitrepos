/**
 * The thumbnail (1280×720). Same look as the carousels (lib/social/slides.tsx): black, white and the
 * logo gradient; every text is fitted into explicit lines first. The video itself is in ./motion.
 */
import type { ReactElement, ReactNode } from "react";
import { ImageResponse } from "next/og";
import { socialFonts } from "@/lib/og/fonts";
import { fitText, segmentLines, type Fitted } from "@/lib/social/fit";
import { Avatar, BLACK, GRAD, WHITE } from "@/lib/social/slides";
import { plain } from "@/lib/social/themes";
import type { Script, ScriptRepo } from "./script";

export const THUMB = { width: 1280, height: 720 } as const;

export interface CardAssets {
  logo: string;
  /** By repo id. */
  avatars: Record<number, string | null>;
}

export async function cardPng(el: ReactElement, size: { width: number; height: number }): Promise<Buffer> {
  return Buffer.from(await new ImageResponse(el, { ...size, fonts: socialFonts() }).arrayBuffer());
}

type Size = { width: number; height: number };

function Canvas({ size, children, glow = "soft", pad = 110, bottom = 110 }: { size: Size; children: ReactNode; glow?: "strong" | "soft"; pad?: number; bottom?: number }) {
  const layer = (bg: string) => <div style={{ position: "absolute", top: 0, left: 0, ...size, display: "flex", backgroundImage: bg }} />;
  return (
    <div style={{ ...size, display: "flex", position: "relative", background: BLACK, color: WHITE, fontFamily: "Inter" }}>
      {layer(`radial-gradient(circle at 92% 0%, rgba(97,43,251,${glow === "strong" ? 0.55 : 0.28}) 0%, rgba(4,157,255,${glow === "strong" ? 0.16 : 0.07}) 28%, rgba(7,7,11,0) 54%)`)}
      {glow === "strong" ? layer("radial-gradient(circle at 0% 100%, rgba(253,38,254,0.24) 0%, rgba(7,7,11,0) 42%)") : null}
      <div style={{ display: "flex", flexDirection: "column", ...size, padding: `${pad}px ${pad}px ${bottom}px` }}>{children}</div>
    </div>
  );
}

/**
 * Headline lines with [[gradient]] words. As in lib/social/slides.tsx, but a gradient run gets room on
 * its right: tight letter spacing makes its box narrower than its last letter, which cuts it at this size.
 */
function Headline({ marked, fit, lineHeight = 1.04 }: { marked: string; fit: Fitted; lineHeight?: number }) {
  const room = Math.round(fit.size * 0.07);
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {segmentLines(marked, fit.lines).map((row, i) => (
        <div key={i} style={{ display: "flex", columnGap: Math.round(fit.size * 0.26), fontFamily: "Geist", fontWeight: 600, fontSize: fit.size, lineHeight, letterSpacing: "-0.045em" }}>
          {row.map((x, j) => (
            <span key={j} style={x.accent ? { backgroundImage: GRAD, backgroundClip: "text", color: "transparent", paddingRight: room, marginRight: -room } : { color: WHITE }}>
              {x.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

const Spacer = () => <div style={{ display: "flex", flex: 1 }} />;

const big = (marked: string, maxWidth: number, maxLines: number, sizes: number[]) => fitText(plain(marked), { kind: "display", sizes, maxWidth, maxLines, letterSpacing: -0.045 });
export function thumbCard(s: Pick<Script, "thumb" | "disclaimer">, a: CardAssets, repos: readonly ScriptRepo[]): ReactElement {
  const fit = big(s.thumb.big, 980, 1, [270, 230, 190]);
  const one = big(s.thumb.marked, 1150, 1, [124, 112, 100, 92]);
  return (
    <Canvas size={THUMB} glow="strong" pad={64} bottom={56}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <Headline marked={`[[${s.thumb.big}]]`} fit={fit} lineHeight={0.95} />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={a.logo} width={92} height={92} alt="" style={{ borderRadius: 26 }} />
      </div>
      <Spacer />
      <Headline marked={s.thumb.marked} fit={one.clipped ? big(s.thumb.marked, 1150, 2, [96, 84, 72]) : one} />
      <div style={{ display: "flex", height: 34 }} />
      <div style={{ display: "flex", gap: 18 }}>
        {repos.slice(0, 6).map((r) => (
          <Avatar key={r.id} src={a.avatars[r.id] ?? null} label={r.name} size={76} />
        ))}
      </div>
    </Canvas>
  );
}
