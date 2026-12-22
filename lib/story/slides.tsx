/**
 * The daily promo Story (1080×1920): three lines of text in one of four layouts, rotated by day.
 * Same system as the carousel slides (canvas, white ladder, logo gradient as light). Text stays
 * inside Instagram's safe area: its own interface covers about 250 px at the top and 340 px at the
 * bottom.
 */
import type { ReactElement, ReactNode } from "react";
import { fitText } from "@/lib/social/fit";
import { toPng, logoDataUri } from "@/lib/social/render";
import { BLACK, GRAD, gradText, Headline, VEILED, w, WHITE } from "@/lib/social/slides";

export const STORY_SIZE = { width: 1080, height: 1920 } as const;
export const STORY_SAFE = { top: 260, bottom: 350, side: 90 } as const;
const INNER = STORY_SIZE.width - STORY_SAFE.side * 2;
export const STORY_VARIANTS = 4;

export interface StoryText {
  title: string;
  price: string;
  dm: string;
}

/** `price` is priceLabel("story", "USD") from config/prices.json. */
export const storyText = (price: string, handle: string): StoryText => ({
  title: "Promote your GitHub repo or product",
  price: `Stories from ${price}`,
  dm: `DM @${handle}`,
});

/** Design for a UK day (YYYY-MM-DD): steps through the variants, one per day. */
export const storyVariant = (ukDay: string) => Math.floor(Date.parse(`${ukDay}T00:00:00Z`) / 86_400_000) % STORY_VARIANTS;

const layer = (bg: string, i: number) => (
  <div key={i} style={{ position: "absolute", top: 0, left: 0, width: STORY_SIZE.width, height: STORY_SIZE.height, display: "flex", backgroundImage: bg }} />
);

function Canvas({ glows, children, center }: { glows: string[]; children: ReactNode; center?: boolean }) {
  return (
    <div style={{ width: STORY_SIZE.width, height: STORY_SIZE.height, display: "flex", background: BLACK, color: WHITE, fontFamily: "Inter", position: "relative" }}>
      {glows.map(layer)}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: center ? "center" : "flex-start",
          justifyContent: "space-between",
          width: STORY_SIZE.width,
          height: STORY_SIZE.height,
          padding: `${STORY_SAFE.top}px ${STORY_SAFE.side}px ${STORY_SAFE.bottom}px`,
        }}
      >
        {children}
      </div>
    </div>
  );
}

function Logo({ src, size }: { src: string; size: number }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} width={size} height={size} alt="" style={{ borderRadius: size * 0.26 }} />;
}

function Pill({ children, wide }: { children: string; wide?: boolean }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: 148,
        ...(wide ? { width: INNER } : { padding: "0 64px" }),
        borderRadius: 74,
        backgroundImage: VEILED,
        border: `1px solid ${w(0.2)}`,
        fontFamily: "Geist",
        fontWeight: 600,
        fontSize: 58,
        letterSpacing: "-0.02em",
        color: WHITE,
      }}
    >
      {children}
    </div>
  );
}

const Rule = () => <div style={{ display: "flex", width: 160, height: 8, borderRadius: 4, backgroundImage: GRAD }} />;

const title = (t: StoryText, sizes: number[], maxWidth = INNER) => ({
  marked: t.title.replace("GitHub repo", "[[GitHub repo]]"),
  fit: fitText(t.title, { kind: "display", sizes, maxWidth, maxLines: 5, letterSpacing: -0.045 }),
});

export function StorySlide({ t, variant, logo }: { t: StoryText; variant: number; logo: string }): ReactElement {
  const [lead, amount] = [t.price.slice(0, t.price.lastIndexOf(" ")), t.price.slice(t.price.lastIndexOf(" ") + 1)];
  if (variant === 0) {
    // Big headline, left.
    return (
      <Canvas glows={["radial-gradient(circle at 90% 8%, rgba(97,43,251,0.6) 0%, rgba(4,157,255,0.16) 30%, rgba(7,7,11,0) 56%)", "radial-gradient(circle at 0% 100%, rgba(253,38,254,0.28) 0%, rgba(7,7,11,0) 44%)"]}>
        <Logo src={logo} size={132} />
        <div style={{ display: "flex", flexDirection: "column", gap: 56 }}>
          <Headline {...title(t, [148, 136, 124])} />
          <div style={{ display: "flex", fontSize: 60, fontWeight: 500, color: w(0.8) }}>{t.price}</div>
        </div>
        <Pill wide>{t.dm}</Pill>
      </Canvas>
    );
  }
  if (variant === 1) {
    // The price is the picture.
    return (
      <Canvas center glows={["radial-gradient(circle at 50% 50%, rgba(97,43,251,0.55) 0%, rgba(4,157,255,0.14) 32%, rgba(7,7,11,0) 60%)"]}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 48 }}>
          <Logo src={logo} size={120} />
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
            {fitText(t.title, { kind: "display", sizes: [84, 76], maxWidth: INNER, maxLines: 3, letterSpacing: -0.045 }).lines.map((l) => (
              <div key={l} style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 84, lineHeight: 1.1, letterSpacing: "-0.04em" }}>
                {l}
              </div>
            ))}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
          <div style={{ display: "flex", fontSize: 64, fontWeight: 500, color: w(0.72) }}>{lead}</div>
          <div style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 300, lineHeight: 1.1, letterSpacing: "-0.055em", ...gradText }}>{amount}</div>
        </div>
        <Pill>{t.dm}</Pill>
      </Canvas>
    );
  }
  if (variant === 2) {
    // A glass card.
    return (
      <Canvas center glows={["radial-gradient(circle at 10% 20%, rgba(4,157,255,0.5) 0%, rgba(97,43,251,0.16) 32%, rgba(7,7,11,0) 58%)", "radial-gradient(circle at 95% 84%, rgba(253,38,254,0.42) 0%, rgba(97,43,251,0.12) 30%, rgba(7,7,11,0) 56%)"]}>
        <Logo src={logo} size={140} />
        <div style={{ display: "flex", flexDirection: "column", width: INNER, padding: "72px 64px", gap: 60, borderRadius: 56, background: "rgba(7,7,11,0.62)", border: `2px solid ${w(0.16)}` }}>
          <Headline {...title(t, [116, 108, 100], INNER - 128)} />
          <Rule />
          <div style={{ display: "flex", fontSize: 56, fontWeight: 500, color: WHITE }}>{t.price}</div>
        </div>
        <div style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 76, letterSpacing: "-0.03em", color: WHITE }}>{t.dm}</div>
      </Canvas>
    );
  }
  // Stacked rows on the gradient's own colours.
  const row = (text: string, dot: string) => (
    <div style={{ display: "flex", alignItems: "center", gap: 36, width: INNER, height: 168, padding: "0 52px", borderRadius: 40, background: w(0.05), border: `1px solid ${w(0.14)}` }}>
      <div style={{ display: "flex", width: 28, height: 28, borderRadius: 14, background: dot }} />
      <div style={{ display: "flex", fontFamily: "Geist", fontWeight: 600, fontSize: 60, letterSpacing: "-0.02em" }}>{text}</div>
    </div>
  );
  return (
    <Canvas glows={["radial-gradient(circle at 50% 0%, rgba(97,43,251,0.55) 0%, rgba(4,157,255,0.14) 32%, rgba(7,7,11,0) 58%)", "radial-gradient(circle at 100% 100%, rgba(253,38,254,0.2) 0%, rgba(7,7,11,0) 42%)"]}>
      <div style={{ display: "flex", flexDirection: "column", gap: 72 }}>
        <Logo src={logo} size={132} />
        <Headline {...title(t, [140, 128, 118])} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
        {row(t.price, "#049DFF")}
        {row(t.dm, "#FD26FE")}
      </div>
    </Canvas>
  );
}

export async function renderStory(t: StoryText, variant: number): Promise<Buffer> {
  return toPng(<StorySlide t={t} variant={variant} logo={await logoDataUri()} />, STORY_SIZE);
}
