/**
 * The pictures of the long-form video (1920×1080), its overlay (lower third + chapter marks), the
 * thumbnail (1280×720) and the teaser (1080×1920). Same look as the carousels (lib/social/slides.tsx):
 * black, white and the logo gradient; every text is fitted into explicit lines first.
 */
import type { ReactElement, ReactNode } from "react";
import { ImageResponse } from "next/og";
import { compactNumber } from "@/lib/format";
import { socialFonts } from "@/lib/og/fonts";
import { ogSafe } from "@/lib/og/text";
import { fitText, segmentLines, type Fitted } from "@/lib/social/fit";
import { Avatar, BLACK, Eyebrow, GRAD, Lines, w, WHITE } from "@/lib/social/slides";
import { plain } from "@/lib/social/themes";
import { perYear, usd } from "./prices";
import { PROMOTE, SITE_HOST, type Script, type ScriptRepo } from "./script";
import type { CardSpec, Scene } from "./timeline";

export const WIDE = { width: 1920, height: 1080 } as const;
export const TALL = { width: 1080, height: 1920 } as const;
export const THUMB = { width: 1280, height: 720 } as const;
/** Where a screenshot sits on its card. */
export const SHOT = { width: 1536, height: 864 } as const;
export const TALL_SHOT = { width: 920, height: 518 } as const;
/** The lower third and chapter marks start here; cards keep their content above it. */
const SAFE_BOTTOM = 150;

export interface CardAssets {
  logo: string;
  /** By repo id. */
  avatars: Record<number, string | null>;
  /** Screenshots per repo index, as data URIs already cut to SHOT (or TALL_SHOT) size. */
  shots: string[][];
  handle: string;
}

/** Renders an element; for photos on cards the plain PNG is fine (ffmpeg reads it once). */
export async function cardPng(el: ReactElement, size: { width: number; height: number }): Promise<Buffer> {
  return Buffer.from(await new ImageResponse(el, { ...size, fonts: socialFonts() }).arrayBuffer());
}

type Size = { width: number; height: number };

function Canvas({ size, children, glow = "soft", pad = 110, bottom = SAFE_BOTTOM }: { size: Size; children: ReactNode; glow?: "strong" | "soft"; pad?: number; bottom?: number }) {
  const layer = (bg: string) => <div style={{ position: "absolute", top: 0, left: 0, ...size, display: "flex", backgroundImage: bg }} />;
  return (
    <div style={{ ...size, display: "flex", position: "relative", background: BLACK, color: WHITE, fontFamily: "Inter" }}>
      {layer(`radial-gradient(circle at 92% 0%, rgba(97,43,251,${glow === "strong" ? 0.55 : 0.28}) 0%, rgba(4,157,255,${glow === "strong" ? 0.16 : 0.07}) 28%, rgba(7,7,11,0) 54%)`)}
      {glow === "strong" ? layer("radial-gradient(circle at 0% 100%, rgba(253,38,254,0.24) 0%, rgba(7,7,11,0) 42%)") : null}
      <div style={{ display: "flex", flexDirection: "column", ...size, padding: `${pad}px ${pad}px ${bottom}px` }}>{children}</div>
    </div>
  );
}

const Brand = ({ a, size = 56 }: { a: CardAssets; size?: number }) => (
  <div style={{ display: "flex", alignItems: "center", gap: size * 0.32 }}>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={a.logo} width={size} height={size} alt="" style={{ borderRadius: size * 0.27 }} />
    <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: size * 0.54, fontWeight: 500, color: w(0.64) }}>{SITE_HOST}</div>
  </div>
);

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
const body = (text: string, maxWidth: number, maxLines: number, sizes: number[]) => fitText(ogSafe(text), { kind: "body", sizes, maxWidth, maxLines });
const name = (text: string, maxWidth: number, maxLines: number, sizes: number[]) => fitText(ogSafe(text) || "?", { kind: "display", sizes, maxWidth, maxLines, letterSpacing: -0.045, breakAfter: ["-", "_", ".", "/"] });

const EYEBROW: Record<Script["family"], string> = { alternatives: "FREE ALTERNATIVES", best: "BEST OPEN SOURCE", trending: "TRENDING THIS WEEK", theme: "OPEN SOURCE" };

function TitleCard({ s, a, disclaimer }: { s: Script; a: CardAssets; disclaimer: boolean }) {
  const marked = s.headline;
  return (
    <Canvas size={WIDE} glow="strong">
      <Eyebrow>{EYEBROW[s.family]}</Eyebrow>
      <Spacer />
      <Headline marked={marked} fit={big(marked, 1600, 3, [168, 150, 132, 116, 100])} />
      <Spacer />
      {disclaimer && s.disclaimer ? <Lines fit={body(s.disclaimer, 1600, 2, [38, 34, 30])} style={{ color: w(0.72), lineHeight: 1.4 }} /> : <Brand a={a} />}
    </Canvas>
  );
}

/** All repos in two columns; `at` is highlighted. */
function RepoList({ s, a, at, eyebrow }: { s: Script; a: CardAssets; at: number | null; eyebrow: string }) {
  const half = Math.ceil(s.repos.length / 2);
  const row = (r: ScriptRepo, i: number) => {
    const on = at === null || at === i;
    return (
      <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 28, height: 168, opacity: on ? 1 : 0.35 }}>
        <Avatar src={a.avatars[r.id] ?? null} label={r.name} size={92} ring={at === i} />
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <Lines fit={name(r.name, 660, 1, [50, 44, 38, 32])} style={{ fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.03em" }} />
          <Lines fit={body(r.short, 660, 2, [27, 25])} style={{ color: w(0.6), lineHeight: 1.3 }} />
        </div>
      </div>
    );
  };
  return (
    <Canvas size={WIDE} pad={90}>
      <Eyebrow>{eyebrow}</Eyebrow>
      <Spacer />
      <div style={{ display: "flex", gap: 60 }}>
        {[s.repos.slice(0, half), s.repos.slice(half)].map((col, c) => (
          <div key={c} style={{ display: "flex", flexDirection: "column", width: 840, gap: 12 }}>
            {col.map((r, i) => row(r, c * half + i))}
          </div>
        ))}
      </div>
      <Spacer />
    </Canvas>
  );
}

function ChapterCard({ s, a, i }: { s: Script; a: CardAssets; i: number }) {
  const r = s.repos[i];
  return (
    <Canvas size={WIDE} glow="strong">
      <div style={{ display: "flex", alignItems: "center", flex: 1, gap: 100 }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 40, width: 360 }}>
          <div style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 340, lineHeight: 1, letterSpacing: "-0.06em", backgroundImage: GRAD, backgroundClip: "text", color: "transparent" }}>{String(i + 1)}</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 34, width: 1200 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
            <Avatar src={a.avatars[r.id] ?? null} label={r.name} size={110} />
            <Lines fit={body(r.owner, 900, 1, [44, 36])} style={{ color: w(0.6) }} />
          </div>
          <Lines fit={name(r.name, 1200, 2, [150, 128, 108, 90, 74])} style={{ fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.045em", lineHeight: 1.04 }} />
          <Lines fit={body(r.short, 1200, 2, [46, 42, 38])} style={{ color: w(0.72), lineHeight: 1.35 }} />
        </div>
      </div>
    </Canvas>
  );
}

const Shot = ({ src, size }: { src: string; size: Size }) => (
  <div style={{ display: "flex", padding: 2, borderRadius: 24, backgroundImage: GRAD }}>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={src} width={size.width} height={size.height} alt="" style={{ borderRadius: 22 }} />
  </div>
);

const ShotCard = ({ src }: { src: string }) => (
  <Canvas size={WIDE} pad={50} bottom={160}>
    <div style={{ display: "flex", flex: 1, alignItems: "center", justifyContent: "center" }}>
      <Shot src={src} size={SHOT} />
    </div>
  </Canvas>
);

function PriceCard({ r }: { r: ScriptRepo }) {
  const p = r.price!;
  return (
    <Canvas size={WIDE} bottom={200}>
      <Eyebrow>WHAT THE PAID APP COSTS</Eyebrow>
      <Spacer />
      <Lines fit={name(`${p.tool} ${p.plan}`, 1600, 1, [84, 72, 60])} style={{ fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.03em" }} />
      <div style={{ display: "flex", height: 24 }} />
      <Headline marked={`[[${usd(p.usdMonth)}]] a month`} fit={big(`${usd(p.usdMonth)} a month`, 1600, 1, [200, 170, 140])} />
      <div style={{ display: "flex", height: 24 }} />
      <Lines fit={body(`${p.startsAt ? "From " : ""}${usd(perYear(p))} a year for one person`, 1600, 1, [50])} style={{ color: w(0.8) }} />
      <Spacer />
      <Lines fit={fitText(ogSafe(`Source: ${new URL(p.url).host}, ${p.fetchedAt.slice(0, 10)}${p.billed === "annual" ? ", billed annually" : ""}`), { kind: "mono", sizes: [28, 24], maxWidth: 1600, maxLines: 1 })} style={{ fontFamily: "JetBrains Mono", color: w(0.5) }} />
    </Canvas>
  );
}

function CommandCard({ r }: { r: ScriptRepo }) {
  const fit = fitText(r.command ?? "", { kind: "mono", sizes: [58, 50, 44, 38], maxWidth: 1430, maxLines: 3, breakAfter: ["/", "-", "@", ":"] });
  return (
    <Canvas size={WIDE} bottom={200}>
      <Eyebrow>{`TRY ${ogSafe(r.name).toUpperCase().slice(0, 40)}`}</Eyebrow>
      <Spacer />
      <div style={{ display: "flex", flexDirection: "column", width: 1700, borderRadius: 28, border: `1px solid ${w(0.14)}`, background: w(0.04) }}>
        <div style={{ display: "flex", gap: 14, padding: "28px 36px", borderBottom: `1px solid ${w(0.1)}` }}>
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ display: "flex", width: 18, height: 18, borderRadius: 9, background: w(0.2) }} />
          ))}
        </div>
        <div style={{ display: "flex", gap: 32, padding: "70px 60px" }}>
          <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: fit.size, lineHeight: 1.4, backgroundImage: GRAD, backgroundClip: "text", color: "transparent" }}>$</div>
          <Lines fit={fit} style={{ fontFamily: "JetBrains Mono", fontWeight: 500, lineHeight: 1.4 }} />
        </div>
      </div>
      <Spacer />
      <Lines fit={body("From the project's README. The link is in the description.", 1600, 1, [34])} style={{ color: w(0.5) }} />
    </Canvas>
  );
}

function StatsCard({ r, a }: { r: ScriptRepo; a: CardAssets }) {
  const cells: [string, string][] = [
    [compactNumber(r.stars), "GitHub stars"],
    ...(r.gained > 0 ? ([[`+${compactNumber(r.gained)}`, "in the last 7 days"]] as [string, string][]) : []),
    ...(r.language ? ([[ogSafe(r.language), "main language"]] as [string, string][]) : []),
    ...(r.licence ? ([[ogSafe(r.licence), "licence"]] as [string, string][]) : []),
  ];
  return (
    <Canvas size={WIDE}>
      <div style={{ display: "flex", alignItems: "center", gap: 32 }}>
        <Avatar src={a.avatars[r.id] ?? null} label={r.name} size={100} />
        <Lines fit={name(`${r.owner}/${r.name}`, 1450, 1, [64, 54, 44, 36])} style={{ fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.03em" }} />
      </div>
      <Spacer />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 40 }}>
        {cells.map(([v, label], i) => (
          <div key={label} style={{ display: "flex", flexDirection: "column", gap: 14, width: 800, padding: "44px 50px", borderRadius: 28, border: `1px solid ${w(0.1)}`, background: w(0.03) }}>
            {i === 1 && r.gained > 0 ? <Headline marked={`[[${v}]]`} fit={name(v, 700, 1, [110, 90, 70])} lineHeight={1.2} /> : <Lines fit={name(v, 700, 1, [110, 90, 70, 54, 40])} style={{ fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.04em", lineHeight: 1.2 }} />}
            <div style={{ display: "flex", fontSize: 32, color: w(0.6) }}>{label}</div>
          </div>
        ))}
      </div>
      <Spacer />
    </Canvas>
  );
}

const CtaCard = ({ a }: { a: CardAssets }) => (
  <Canvas size={WIDE} glow="strong">
    <div style={{ display: "flex", flexDirection: "column", flex: 1, alignItems: "center", justifyContent: "center", gap: 44 }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={a.logo} width={128} height={128} alt="" style={{ borderRadius: 34 }} />
      <Headline marked={`[[${SITE_HOST}]]`} fit={big(SITE_HOST, 1700, 1, [140, 120])} />
      <div style={{ display: "flex", fontSize: 46, color: w(0.72) }}>What is trending on GitHub, every hour. Free.</div>
      <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: 34, color: w(0.5) }}>{`Promote your project: ${PROMOTE}`}</div>
    </div>
  </Canvas>
);

export function sceneCard(spec: CardSpec, s: Script, a: CardAssets): ReactElement {
  switch (spec.kind) {
    case "title":
      return <TitleCard s={s} a={a} disclaimer={spec.disclaimer} />;
    case "list":
      return <RepoList s={s} a={a} at={null} eyebrow="IN THIS VIDEO" />;
    case "recap":
      return <RepoList s={s} a={a} at={spec.at} eyebrow="RECAP" />;
    case "chapter":
      return <ChapterCard s={s} a={a} i={spec.repo} />;
    case "shot":
      return <ShotCard src={a.shots[spec.repo][spec.shot]} />;
    case "price":
      return <PriceCard r={s.repos[spec.repo]} />;
    case "command":
      return <CommandCard r={s.repos[spec.repo]} />;
    case "stats":
      return <StatsCard r={s.repos[spec.repo]} a={a} />;
    case "cta":
      return <CtaCard a={a} />;
  }
}

/** Transparent layer over a scene: the repo's name (not on its chapter card) and the chapter marks. */
export function overlayCard(sc: Pick<Scene, "repo" | "segment" | "card">, s: Script): ReactElement {
  const r = sc.repo === null || sc.card.kind === "chapter" ? null : s.repos[sc.repo];
  const n = s.segments.length;
  return (
    <div style={{ ...WIDE, display: "flex", flexDirection: "column", justifyContent: "flex-end", padding: "0 80px 34px", color: WHITE }}>
      {r ? (
        <div style={{ display: "flex", marginBottom: 26 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 22, height: 66, padding: "0 30px 0 14px", borderRadius: 33, background: "rgba(7,7,11,0.92)", border: `1px solid ${w(0.16)}` }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: 42, minWidth: 42, borderRadius: 21, backgroundImage: GRAD, fontFamily: "Geist", fontWeight: 600, fontSize: 26 }}>{String(sc.repo! + 1)}</div>
            <Lines fit={fitText(ogSafe(`${r.owner}/${r.name}`), { kind: "mono", sizes: [30, 26, 22], maxWidth: 1300, maxLines: 1 })} style={{ fontFamily: "JetBrains Mono", fontWeight: 500 }} />
          </div>
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 12 }}>
        {Array.from({ length: n }, (_, i) => (
          <div key={i} style={{ display: "flex", flex: 1, height: 6, borderRadius: 3, ...(i === sc.segment ? { backgroundImage: GRAD } : { background: w(i < sc.segment ? 0.5 : 0.16) }) }} />
        ))}
      </div>
    </div>
  );
}

/** The bar that grows along the bottom edge. */
export const progressBar = (width: number): ReactElement => <div style={{ display: "flex", width, height: 8, backgroundImage: GRAD }} />;

export function thumbCard(s: Pick<Script, "thumb" | "disclaimer">, a: Pick<CardAssets, "logo" | "avatars">, repos: readonly ScriptRepo[]): ReactElement {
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

// ---------------------------------------------------------------------------
// Teaser
// ---------------------------------------------------------------------------

/** The renderer lays a fragment's children out in a row, so they need a box of their own. */
const Column = ({ children }: { children: ReactNode }) => <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>{children}</div>;

/** Card `i` of the teaser: hook, the top 3, then where to watch. Text stays clear of the apps' buttons. */
export function teaserCard(i: number, s: Script, a: CardAssets, handle: string): ReactElement {
  const frame = (children: ReactNode, glow: "strong" | "soft" = "strong") => (
    <Canvas size={TALL} glow={glow} pad={80} bottom={400}>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, paddingTop: 140 }}>{children}</div>
    </Canvas>
  );
  if (i === 0) {
    const marked = s.headline;
    return frame(
      <Column>
        <Eyebrow>{EYEBROW[s.family]}</Eyebrow>
        <Spacer />
        <Headline marked={marked} fit={big(marked, 920, 5, [150, 134, 118, 102, 88])} />
        <Spacer />
        {s.disclaimer ? <Lines fit={body(s.disclaimer, 920, 3, [34, 30])} style={{ color: w(0.72), lineHeight: 1.4 }} /> : <Brand a={a} />}
      </Column>,
    );
  }
  if (i > 3) {
    return frame(
      <Column>
        <Spacer />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={a.logo} width={140} height={140} alt="" style={{ borderRadius: 38 }} />
        <div style={{ display: "flex", height: 50 }} />
        <Headline marked={`Full video on [[YouTube]]`} fit={big("Full video on YouTube", 920, 2, [140, 124])} />
        <div style={{ display: "flex", height: 40 }} />
        <Lines fit={fitText(`@${handle}`, { kind: "mono", sizes: [60, 50], maxWidth: 920, maxLines: 1 })} style={{ fontFamily: "JetBrains Mono", fontWeight: 500, color: w(0.8) }} />
        <Spacer />
      </Column>,
    );
  }
  const r = s.repos[i - 1];
  const shot = a.shots[i - 1]?.[0];
  return frame(
    <Column>
      <div style={{ display: "flex", alignItems: "center", gap: 32 }}>
        <div style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 200, lineHeight: 1, letterSpacing: "-0.06em", backgroundImage: GRAD, backgroundClip: "text", color: "transparent" }}>{String(i)}</div>
        <Avatar src={a.avatars[r.id] ?? null} label={r.name} size={120} />
      </div>
      <div style={{ display: "flex", height: 24 }} />
      <Lines fit={name(r.name, 920, 2, [112, 96, 80, 66])} style={{ fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.045em", lineHeight: 1.05 }} />
      <div style={{ display: "flex", height: 24 }} />
      <Lines fit={body(r.short, 920, 3, [44, 40])} style={{ color: w(0.72), lineHeight: 1.35 }} />
      <Spacer />
      {shot ? <Shot src={shot} size={{ width: 916, height: TALL_SHOT.height }} /> : null}
    </Column>,
    "soft",
  );
}
