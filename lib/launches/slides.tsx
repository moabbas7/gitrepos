/**
 * Launch carousel (1080×1350): cover, what it is, key features, how to try it, related repos (only
 * when there are some) and the usual CTA slide. Text only: no company logos or screenshots.
 */
import type { ReactElement } from "react";
import { compactNumber } from "@/lib/format";
import { ogSafe } from "@/lib/og/text";
import { fitText } from "@/lib/social/fit";
import { loadAssets, toPng } from "@/lib/social/render";
import { ukDayLabel } from "@/lib/social/schedule";
import { Avatar, CtaSlide, Eyebrow, Footer, Frame, GRAD, Headline, INNER, Lines, w, WHITE, type SlideAssets } from "@/lib/social/slides";
import type { SocialRepo } from "@/lib/social/types";
import { launchTitle, type LaunchCopy } from "./copy";

export interface LaunchSlidesInput {
  copy: LaunchCopy;
  at: Date;
  /** e.g. "openai.com" */
  sourceLabel: string;
  repos: readonly SocialRepo[];
  handle: string;
  price: string;
  site: string;
}

interface Pos {
  a: SlideAssets;
  handle: string;
  index: number;
  total: number;
}

const foot = (p: Pos) => <Footer logo={p.a.logo} handle={p.handle} index={p.index} total={p.total} />;

function Cover({ i, p }: { i: LaunchSlidesInput; p: Pos }) {
  const marked = `${i.copy.company} just launched [[${i.copy.product}]]`;
  const fit = fitText(launchTitle(i.copy), { kind: "display", sizes: [132, 120, 108, 96, 84, 74], maxWidth: INNER, maxLines: 5, letterSpacing: -0.045 });
  return (
    <Frame variant="cover" footer={foot(p)}>
      <Eyebrow>{`NEW LAUNCH · ${ukDayLabel(i.at)}`}</Eyebrow>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, justifyContent: "center", gap: 44 }}>
        <Headline marked={marked} fit={fit} />
        <div style={{ display: "flex", fontSize: 38, color: w(0.64) }}>What it is, what&apos;s new and how to try it.</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 56, fontFamily: "JetBrains Mono", fontSize: 26, fontWeight: 500, color: w(0.5) }}>
        <div style={{ display: "flex" }}>{`Source: ${i.sourceLabel}`}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 14, letterSpacing: "0.08em" }}>
          SWIPE
          <svg width="34" height="20" viewBox="0 0 34 20">
            <path d="M2 10 H30 M22 3 L30 10 L22 17" fill="none" stroke="rgba(250,250,250,0.5)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>
    </Frame>
  );
}

function TextSlide({ eyebrow, heading, lines, source, p }: { eyebrow: string; heading: string; lines: string[]; source: string; p: Pos }) {
  const single = lines.length === 1;
  const sizes = single ? [58, 54, 50, 46, 42] : lines.length > 3 ? [40, 38, 36, 34] : [46, 42, 40, 38];
  return (
    <Frame variant="repo" footer={foot(p)}>
      <Eyebrow>{eyebrow}</Eyebrow>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, justifyContent: "center", gap: 60 }}>
        <Headline marked={heading} fit={fitText(heading.replace(/\[\[|\]\]/g, ""), { kind: "display", sizes: [92, 84, 76, 68, 60], maxWidth: INNER, maxLines: 2, letterSpacing: -0.045 })} />
        {single ? (
          <Lines fit={fitText(lines[0], { kind: "body", sizes, maxWidth: INNER, maxLines: 8 })} style={{ fontFamily: "Inter", fontWeight: 500, lineHeight: 1.4, color: WHITE }} />
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
            {lines.map((l) => {
              const fit = fitText(l, { kind: "body", sizes, maxWidth: INNER - 128, maxLines: 4 });
              return (
                <div key={l} style={{ display: "flex", gap: 28, padding: "32px 36px", borderRadius: 28, background: w(0.04), border: `1px solid ${w(0.1)}` }}>
                  <div style={{ display: "flex", width: 28, height: 6, marginTop: Math.round(fit.size * 0.62), borderRadius: 3, backgroundImage: GRAD }} />
                  <Lines fit={fit} style={{ fontFamily: "Inter", fontWeight: 500, lineHeight: 1.35, color: WHITE }} />
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div style={{ display: "flex", marginBottom: 40, fontFamily: "JetBrains Mono", fontSize: 24, fontWeight: 500, color: w(0.5) }}>{`Source: ${source}`}</div>
    </Frame>
  );
}

function ReposSlide({ repos, p }: { repos: readonly SocialRepo[]; p: Pos }) {
  return (
    <Frame variant="repo" footer={foot(p)}>
      <Eyebrow>RELATED ON GITHUB</Eyebrow>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, justifyContent: "center", gap: 32 }}>
        <Headline marked="Repos [[to go with it]]" fit={fitText("Repos to go with it", { kind: "display", sizes: [84, 76], maxWidth: INNER, maxLines: 1, letterSpacing: -0.045 })} />
        {repos.map((r) => (
          <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 28, padding: "28px 32px", borderRadius: 28, background: w(0.04), border: `1px solid ${w(0.1)}` }}>
            <Avatar src={p.a.avatars[r.id] ?? null} label={r.name} size={96} />
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <Lines fit={fitText(`${ogSafe(r.owner)}/${ogSafe(r.name)}`, { kind: "mono", sizes: [34, 30, 26], maxWidth: INNER - 220, maxLines: 2, breakAfter: ["/", "-", "_", "."] })} style={{ fontFamily: "JetBrains Mono", fontWeight: 500, color: WHITE }} />
              <Lines fit={fitText(ogSafe(r.description ?? r.summary ?? ""), { kind: "body", sizes: [28], maxWidth: INNER - 220, maxLines: 2 })} style={{ fontFamily: "Inter", lineHeight: 1.35, color: w(0.64) }} />
              <div style={{ display: "flex", fontFamily: "JetBrains Mono", fontSize: 24, fontWeight: 500, color: w(0.5) }}>{`${compactNumber(r.stars)} GitHub stars`}</div>
            </div>
          </div>
        ))}
      </div>
    </Frame>
  );
}

export async function renderLaunch(i: LaunchSlidesInput, fetchImpl?: typeof fetch): Promise<{ pngs: Buffer[]; altTexts: string[] }> {
  const a = await loadAssets(i.repos, fetchImpl);
  const total = 5 + (i.repos.length ? 1 : 0);
  let n = 0;
  const pos = (): Pos => ({ a, handle: i.handle, index: n++, total });
  const slides: { el: ReactElement; alt: string }[] = [
    { el: <Cover i={i} p={pos()} />, alt: `Cover: ${launchTitle(i.copy)}` },
    { el: <TextSlide eyebrow="WHAT IT IS" heading={`[[${i.copy.product}]]`} lines={[i.copy.what]} source={i.sourceLabel} p={pos()} />, alt: `What it is: ${i.copy.what}` },
    { el: <TextSlide eyebrow="KEY FEATURES" heading="What's [[new]]" lines={i.copy.features} source={i.sourceLabel} p={pos()} />, alt: `Key features: ${i.copy.features.join(" ")}` },
    { el: <TextSlide eyebrow="HOW TO TRY IT" heading="How to [[try it]]" lines={i.copy.how} source={i.sourceLabel} p={pos()} />, alt: `How to try it: ${i.copy.how.join(" ")}` },
  ];
  if (i.repos.length) slides.push({ el: <ReposSlide repos={i.repos} p={pos()} />, alt: `Related repos: ${i.repos.map((r) => `${r.owner}/${r.name}`).join(", ")}` });
  const last = pos();
  slides.push({ el: <CtaSlide p={{ price: i.price, site: i.site, eyebrow: "THAT'S THE LAUNCH" }} a={a} handle={i.handle} index={last.index} total={total} />, alt: "Comment LINK for every link" });
  return { pngs: await Promise.all(slides.map((s) => toPng(s.el))), altTexts: slides.map((s) => s.alt) };
}
