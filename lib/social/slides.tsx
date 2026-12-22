/**
 * Instagram carousel slides (1080×1350), rendered at job time with next/og (satori + resvg), like
 * the OG images. GitRepos v2 only: canvas #07070B, white at the opacity ladder, the logo gradient
 * as light (glows, key numbers, the active dot). Every text block is pre-fitted into explicit
 * lines (lib/social/fit.ts), so nothing wraps unpredictably or overflows.
 */
import type { ReactElement, ReactNode } from "react";
import { compactNumber } from "@/lib/format";
import { ogSafe } from "@/lib/og/text";
import { fitText, segmentLines, type Fitted } from "./fit";
import type { PostKind, RepoCopy, SocialRepo } from "./types";

export const SLIDE_SIZE = { width: 1080, height: 1350 } as const;

export const BLACK = "#07070B";
export const WHITE = "#FAFAFA";
export const GRAD = "linear-gradient(90deg, #049DFF 0%, #612BFB 50%, #FD26FE 100%)";
export const VEILED = "linear-gradient(rgba(7,7,11,0.3), rgba(7,7,11,0.3)), linear-gradient(90deg, #049DFF, #612BFB, #FD26FE)";
export const w = (a: number) => `rgba(250,250,250,${a})`;

const PAD = 80;
export const INNER = SLIDE_SIZE.width - PAD * 2; // 920

/** Avatar images are passed in as data URIs (fetched by the caller); null = monogram. */
export interface SlideAssets {
  logo: string;
  avatars: Record<number, string | null>;
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

function Glows({ variant }: { variant: "cover" | "repo" | "cta" }) {
  const layer = (bg: string) => (
    <div style={{ position: "absolute", top: 0, left: 0, width: SLIDE_SIZE.width, height: SLIDE_SIZE.height, display: "flex", backgroundImage: bg }} />
  );
  if (variant === "cover") {
    return (
      <>
        {layer("radial-gradient(circle at 86% 6%, rgba(97,43,251,0.55) 0%, rgba(4,157,255,0.16) 30%, rgba(7,7,11,0) 56%)")}
        {layer("radial-gradient(circle at 0% 100%, rgba(253,38,254,0.24) 0%, rgba(7,7,11,0) 42%)")}
      </>
    );
  }
  if (variant === "cta") {
    return (
      <>
        {layer("radial-gradient(circle at 50% 38%, rgba(97,43,251,0.42) 0%, rgba(4,157,255,0.12) 30%, rgba(7,7,11,0) 58%)")}
        {layer("radial-gradient(circle at 100% 100%, rgba(253,38,254,0.18) 0%, rgba(7,7,11,0) 40%)")}
      </>
    );
  }
  return layer("radial-gradient(circle at 100% 0%, rgba(97,43,251,0.30) 0%, rgba(4,157,255,0.08) 28%, rgba(7,7,11,0) 50%)");
}

export function Footer({ logo, handle, index, total }: { logo: string; handle: string; index: number; total: number }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: 64 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={logo} width={52} height={52} alt="" style={{ borderRadius: 14 }} />
        <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: 28, fontWeight: 500, color: w(0.64) }}>@{handle}</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        {Array.from({ length: total }, (_, i) =>
          i === index ? (
            <div key={i} style={{ display: "flex", width: 36, height: 12, borderRadius: 6, backgroundImage: GRAD }} />
          ) : (
            <div key={i} style={{ display: "flex", width: 12, height: 12, borderRadius: 6, background: w(0.2) }} />
          ),
        )}
      </div>
    </div>
  );
}

export function Frame({ children, variant, footer }: { children: ReactNode; variant: "cover" | "repo" | "cta"; footer: ReactElement }) {
  // Glows sit on the unpadded canvas (absolute layers are laid out inside the padding box).
  return (
    <div style={{ width: SLIDE_SIZE.width, height: SLIDE_SIZE.height, display: "flex", background: BLACK, color: WHITE, fontFamily: "Inter", position: "relative" }}>
      <Glows variant={variant} />
      <div style={{ display: "flex", flexDirection: "column", width: SLIDE_SIZE.width, height: SLIDE_SIZE.height, padding: `${PAD}px ${PAD}px 64px` }}>
        <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>{children}</div>
        {footer}
      </div>
    </div>
  );
}

export function Eyebrow({ children }: { children: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
      <div style={{ display: "flex", width: 12, height: 12, borderRadius: 6, backgroundImage: GRAD }} />
      <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: 26, fontWeight: 500, letterSpacing: "0.08em", color: w(0.5) }}>{children}</div>
    </div>
  );
}

export const gradText = { backgroundImage: GRAD, backgroundClip: "text", color: "transparent" } as const;

/** Fitted lines of a headline with [[gradient]] words. */
export function Headline({ marked, fit, lineHeight = 1.04 }: { marked: string; fit: Fitted; lineHeight?: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {segmentLines(marked, fit.lines).map((row, i) => (
        <div key={i} style={{ display: "flex", columnGap: Math.round(fit.size * 0.26), fontFamily: "Geist", fontWeight: 600, fontSize: fit.size, lineHeight, letterSpacing: "-0.045em" }}>
          {row.map((s, j) => (
            <span key={j} style={s.accent ? gradText : { color: WHITE }}>
              {s.text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Plain fitted lines. */
export function Lines({ fit, style }: { fit: Fitted; style: Record<string, string | number> }) {
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {fit.lines.map((l, i) => (
        <div key={i} style={{ display: "flex", fontSize: fit.size, ...style }}>
          {l}
        </div>
      ))}
    </div>
  );
}

export function Avatar({ src, label, size, ring }: { src: string | null; label: string; size: number; ring?: boolean }) {
  const inner = src ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} width={size} height={size} alt="" style={{ borderRadius: size * 0.22 }} />
  ) : (
    <div
      style={{
        display: "flex",
        width: size,
        height: size,
        borderRadius: size * 0.22,
        background: w(0.06),
        border: `1px solid ${w(0.1)}`,
        alignItems: "center",
        justifyContent: "center",
        fontFamily: "Geist",
        fontWeight: 600,
        fontSize: size * 0.44,
        color: WHITE,
      }}
    >
      {(ogSafe(label)[0] ?? "?").toUpperCase()}
    </div>
  );
  return (
    <div style={{ display: "flex", padding: 4, borderRadius: size * 0.22 + 4, ...(ring ? { backgroundImage: GRAD } : { background: BLACK }) }}>
      <div style={{ display: "flex", padding: 4, borderRadius: size * 0.22 + 2, background: BLACK }}>{inner}</div>
    </div>
  );
}

function Pill({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        height: 60,
        padding: "0 24px",
        borderRadius: 30,
        background: w(0.03),
        border: `1px solid ${w(0.1)}`,
        fontFamily: "JetBrains Mono",
        fontWeight: 500,
        fontSize: 28,
        color: WHITE,
      }}
    >
      {children}
    </div>
  );
}

const Star = () => (
  <svg width="26" height="26" viewBox="0 0 24 24">
    <path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3 6.1 20.6l1.3-6.6L2.5 9.4l6.6-.8z" fill="rgba(250,250,250,0.64)" />
  </svg>
);

const Up = () => (
  <svg width="20" height="20" viewBox="0 0 10 10">
    <defs>
      <linearGradient id="up" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="#049DFF" />
        <stop offset="0.5" stopColor="#612BFB" />
        <stop offset="1" stopColor="#FD26FE" />
      </linearGradient>
    </defs>
    <path d="M5 1 L9.5 9 L0.5 9 Z" fill="url(#up)" />
  </svg>
);

/** Path coordinates for a sparkline (pure, tested via the slide render). */
export function sparkPath(values: readonly number[], width: number, height: number, pad = 6): { line: string; area: string } {
  const vs = values.length ? values : [0];
  const max = Math.max(1, ...vs);
  const step = vs.length > 1 ? (width - pad * 2) / (vs.length - 1) : 0;
  const pts = vs.map((v, i) => [pad + i * step, height - pad - (Math.max(0, v) / max) * (height - pad * 2)] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)} ${height} L${pts[0][0].toFixed(1)} ${height} Z`;
  return { line, area };
}

function Sparkline({ values, width, height }: { values: readonly number[]; width: number; height: number }) {
  const { line, area } = sparkPath(values, width, height);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
      <defs>
        <linearGradient id="sl" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#049DFF" />
          <stop offset="0.5" stopColor="#612BFB" />
          <stop offset="1" stopColor="#FD26FE" />
        </linearGradient>
        <linearGradient id="sa" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#612BFB" stopOpacity="0.28" />
          <stop offset="1" stopColor="#612BFB" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill="url(#sa)" />
      <path d={line} fill="none" stroke="url(#sl)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Slides
// ---------------------------------------------------------------------------

export interface CoverProps {
  eyebrow: string;
  headline: string; // with [[gradient]] words
  sub: string;
  repos: readonly SocialRepo[];
  /** Theme disclaimer, shown in full under the subline. */
  disclaimer?: string | null;
}

export function coverFits(p: CoverProps) {
  return {
    headline: fitText(p.headline.replace(/\[\[|\]\]/g, ""), { kind: "display", sizes: [128, 116, 104, 94, 84, 76], maxWidth: INNER, maxLines: 4, letterSpacing: -0.045 }),
    sub: fitText(p.sub, { kind: "body", sizes: [36, 34, 32], maxWidth: INNER, maxLines: 3 }),
    disclaimer: p.disclaimer ? fitText(p.disclaimer, { kind: "body", sizes: [30, 28, 26], maxWidth: INNER - 64, maxLines: 3 }) : null,
  };
}

/** Avatar size and overlap so n avatars fit beside "SWIPE →" (720 px): 112 for 5, ~70 for 10. */
export function avatarRow(n: number): { size: number; overlap: number; width: number } {
  const MAX_W = INNER - 200;
  // Each avatar renders at size + 16 (two 4 px rings); neighbours overlap by 18%.
  let size = 112;
  const width = (sz: number) => n * (sz + 16) - Math.max(0, n - 1) * Math.round((sz + 16) * 0.18);
  while (size > 40 && width(size) > MAX_W) size -= 2;
  return { size, overlap: Math.round((size + 16) * 0.18), width: width(size) };
}

export function CoverSlide({ p, a, handle, total }: { p: CoverProps; a: SlideAssets; handle: string; total: number }) {
  const f = coverFits(p);
  const row = avatarRow(p.repos.length);
  return (
    <Frame variant="cover" footer={<Footer logo={a.logo} handle={handle} index={0} total={total} />}>
      <Eyebrow>{p.eyebrow}</Eyebrow>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, justifyContent: "center", gap: 40 }}>
        <Headline marked={p.headline} fit={f.headline} />
        <Lines fit={f.sub} style={{ fontFamily: "Inter", lineHeight: 1.45, color: w(0.64) }} />
        {f.disclaimer && (
          <div style={{ display: "flex", padding: "24px 32px", borderRadius: 20, background: w(0.05), border: `1px solid ${w(0.16)}` }}>
            <Lines fit={f.disclaimer} style={{ fontFamily: "Inter", fontWeight: 500, lineHeight: 1.4, color: w(0.86) }} />
          </div>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 56 }}>
        <div style={{ display: "flex" }}>
          {p.repos.map((r, i) => (
            <div key={r.id} style={{ display: "flex", marginLeft: i ? -row.overlap : 0 }}>
              <Avatar src={a.avatars[r.id] ?? null} label={r.name} size={row.size} ring={i === 0} />
            </div>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 14, fontFamily: "JetBrains Mono", fontSize: 26, fontWeight: 500, letterSpacing: "0.08em", color: w(0.5) }}>
          SWIPE
          <svg width="34" height="20" viewBox="0 0 34 20">
            <path d="M2 10 H30 M22 3 L30 10 L22 17" fill="none" stroke="rgba(250,250,250,0.5)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>
    </Frame>
  );
}

export interface RepoSlideProps {
  rank: number;
  kind: PostKind;
  repo: SocialRepo;
  copy: RepoCopy;
  /** Top-right label for theme posts (default: TRENDING TODAY / TOP OF THE WEEK). */
  label?: string;
}

export function repoFits(p: RepoSlideProps) {
  const owner = ogSafe(p.repo.owner) || p.repo.owner;
  const name = ogSafe(p.repo.name) || p.repo.name;
  const NAME_W = INNER - 140 - 32; // beside the avatar
  return {
    owner: fitText(`${owner}/`, { kind: "mono", sizes: [32, 28, 24], maxWidth: NAME_W, maxLines: 1, breakAfter: ["-", "_", "."] }),
    name: fitText(name, { kind: "mono", sizes: [64, 56, 48, 42, 36], maxWidth: NAME_W, maxLines: 2, breakAfter: ["-", "_", "."] }),
    line: fitText(p.copy.line, { kind: "body", sizes: [42, 39, 36, 33], maxWidth: INNER, maxLines: 3 }),
    points: p.copy.points.map((pt) => fitText(pt, { kind: "body", sizes: [32, 30, 28], maxWidth: INNER - 44, maxLines: 2 })),
    url: fitText(`github.com/${owner}/${name}`, { kind: "mono", sizes: [26, 24, 22, 20], maxWidth: INNER, maxLines: 1, breakAfter: ["/", "-"] }),
  };
}

export function RepoSlide({ p, a, handle, index, total }: { p: RepoSlideProps; a: SlideAssets; handle: string; index: number; total: number }) {
  const f = repoFits(p);
  const r = p.repo;
  const topics = r.topics.map((t) => ogSafe(t)).filter((t) => t && t.length <= 24).slice(0, 4);
  const gainedLabel = p.kind === "weekly" ? "this week" : "today";
  return (
    <Frame variant="repo" footer={<Footer logo={a.logo} handle={handle} index={index} total={total} />}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
        <div style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 88, lineHeight: 1, letterSpacing: "-0.04em", ...gradText }}>#{p.rank}</div>
        <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: 24, fontWeight: 500, letterSpacing: "0.08em", color: w(0.5) }}>
          {p.label ?? (p.kind === "weekly" ? "TOP OF THE WEEK" : "TRENDING TODAY")}
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 32, marginTop: 40 }}>
        <Avatar src={a.avatars[r.id] ?? null} label={r.name} size={124} ring={p.rank === 1} />
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <Lines fit={f.owner} style={{ fontFamily: "JetBrains Mono", fontWeight: 500, color: w(0.5), lineHeight: 1.2 }} />
          <Lines fit={f.name} style={{ fontFamily: "JetBrains Mono", fontWeight: 500, color: WHITE, lineHeight: 1.12, letterSpacing: "-0.02em" }} />
        </div>
      </div>

      <div style={{ display: "flex", marginTop: 40 }}>
        <Lines fit={f.line} style={{ fontFamily: "Inter", fontWeight: 500, lineHeight: 1.35, color: WHITE }} />
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 18, marginTop: 36 }}>
        {f.points.map((pt, i) => (
          <div key={i} style={{ display: "flex", gap: 20 }}>
            <div style={{ display: "flex", width: 24, height: 4, marginTop: Math.round(pt.size * 0.68), borderRadius: 2, backgroundImage: GRAD }} />
            <Lines fit={pt} style={{ fontFamily: "Inter", lineHeight: 1.4, color: w(0.72) }} />
          </div>
        ))}
      </div>

      <div style={{ display: "flex", flex: 1 }} />

      <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
        <Pill>
          <Star />
          {compactNumber(r.stars)}
        </Pill>
        <Pill>
          <Up />+{compactNumber(r.gained)} {gainedLabel}
        </Pill>
        {r.language && <Pill>{ogSafe(r.language)}</Pill>}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 28 }}>
        <Sparkline values={r.spark} width={INNER} height={120} />
        <div style={{ display: "flex", justifyContent: "space-between", fontFamily: "JetBrains Mono", fontSize: 20, fontWeight: 500, letterSpacing: "0.08em", color: w(0.5) }}>
          <span>{p.kind === "weekly" ? "STARS GAINED SINCE SATURDAY" : "STARS PER DAY"}</span>
          <span>{p.kind === "weekly" ? "SAT – FRI" : "LAST 7 DAYS"}</span>
        </div>
      </div>

      {topics.length > 0 && (
        <div style={{ display: "flex", gap: 12, marginTop: 24 }}>
          {topics.map((t) => (
            <div key={t} style={{ display: "flex", height: 44, alignItems: "center", padding: "0 18px", borderRadius: 22, border: `1px solid ${w(0.1)}`, fontFamily: "JetBrains Mono", fontSize: 22, fontWeight: 500, color: w(0.64) }}>
              {t}
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "flex", marginTop: 24, marginBottom: 36 }}>
        <Lines fit={f.url} style={{ fontFamily: "JetBrains Mono", fontWeight: 500, color: w(0.5) }} />
      </div>
    </Frame>
  );
}

export interface CtaProps {
  /** e.g. "£2.99" */
  price: string;
  site: string;
  /** Default: THAT'S THE LIST */
  eyebrow?: string;
  /** TikTok: point to this address instead of "Comment LINK" (there is no comment-to-DM there). */
  links?: string;
}

export function CtaSlide({ p, a, handle, index, total }: { p: CtaProps; a: SlideAssets; handle: string; index: number; total: number }) {
  const row = (label: ReactNode, value: ReactNode, primary = false) => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        height: 120,
        padding: "0 40px",
        borderRadius: 24,
        ...(primary ? { backgroundImage: VEILED } : { background: w(0.03) }),
        border: `1px solid ${primary ? w(0.16) : w(0.08)}`,
      }}
    >
      <div style={{ display: "flex", fontFamily: "Inter", fontSize: 34, fontWeight: 500, color: primary ? WHITE : w(0.72) }}>{label}</div>
      <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: 32, fontWeight: 500, color: WHITE }}>{value}</div>
    </div>
  );
  return (
    <Frame variant="cta" footer={<Footer logo={a.logo} handle={handle} index={index} total={total} />}>
      <Eyebrow>{p.eyebrow ?? "THAT'S THE LIST"}</Eyebrow>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, justifyContent: "center", gap: 28 }}>
        {p.links ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 24, fontFamily: "Geist", fontWeight: 600, letterSpacing: "-0.045em", marginBottom: 36 }}>
            <div style={{ display: "flex", fontSize: 128, lineHeight: 1.02 }}>All links:</div>
            <div style={{ display: "flex", fontSize: 72, lineHeight: 1.1 }}>
              <span style={gradText}>{p.links}</span>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", fontFamily: "Geist", fontWeight: 600, fontSize: 112, lineHeight: 1.02, letterSpacing: "-0.045em", marginBottom: 36 }}>
            <div style={{ display: "flex", gap: 28 }}>
              <span>Comment</span>
              <span style={gradText}>LINK</span>
            </div>
            <div style={{ display: "flex" }}>for every link</div>
          </div>
        )}
        {row("Full list, updated hourly", p.site.replace(/^https?:\/\//, ""))}
        {row("Trending repos twice a day", `Follow @${handle}`)}
        {row("Get your repo featured", `from ${p.price}`, true)}
      </div>
    </Frame>
  );
}
