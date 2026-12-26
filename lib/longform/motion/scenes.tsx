/** What each beat shows. Every scene is drawn from the beat's own frame number, so frames can be drawn in any order. */
import type { ReactNode } from "react";
import { Img, staticFile } from "remotion";
import { compactNumber } from "../../format";
import type { Beat, Word } from "../timeline";
import type { MotionProps, MotionRepo, Pic } from "./props";
import { Avatar, BrowserFrame, counted, Cursor, ease, Eyebrow, Grad, GRAD, Headline, linear, pop, rise, Text, w, W } from "./ui";

interface SceneProps {
  p: MotionProps;
  beat: Beat;
  /** Frame within the beat, and the beat's length. */
  f: number;
  len: number;
}

const Left = ({ children, width = 1180 }: { children: ReactNode; width?: number }) => <div style={{ position: "absolute", left: 100, top: 90, bottom: 190, width, display: "flex", flexDirection: "column", justifyContent: "center" }}>{children}</div>;
const repoUrl = (r: MotionRepo) => `github.com/${r.owner}/${r.name}`;

/** Cold open: the tools slide past, the claim is complete after two seconds. */
function Claim({ p, f }: SceneProps) {
  const cards = p.repos.map((r, i) => ({ r, i, pic: r.shots[0] as Pic | undefined }));
  const step = 696;
  const x = linear(f, 0, 165, 0, -Math.max(0, cards.length * step - 1880));
  return (
    <>
      <div style={{ position: "absolute", top: 64, left: 20, display: "flex", gap: 36, transform: `translateX(${x}px)` }}>
        {cards.map(({ r, i, pic }) => {
          const s = pop(f, i * 4);
          return (
            <div key={i} style={{ width: 660, height: 371, flexShrink: 0, padding: 2, boxSizing: "border-box", borderRadius: 22, backgroundImage: GRAD, transform: `translateY(${(1 - s) * 140}px) scale(${0.85 + 0.15 * s})`, opacity: Math.min(1, s * 1.4) }}>
              {pic ? (
                <Img src={staticFile(pic.src)} style={{ width: 656, height: 367, borderRadius: 20, objectFit: "cover", objectPosition: "top" }} />
              ) : (
                <div style={{ width: 656, height: 367, borderRadius: 20, background: "#0D0D13", display: "flex", alignItems: "center", gap: 28, padding: 48, boxSizing: "border-box" }}>
                  <Avatar src={r.avatar} label={r.name} size={110} />
                  <Text font="Geist" sizes={[60, 50, 40, 32]} width={410} lines={2}>{r.name}</Text>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div style={{ position: "absolute", left: 100, top: 490, height: 460, display: "flex", alignItems: "center" }}>
        <Headline marked={p.claim} f={f} width={1180} sizes={[128, 116, 104, 92, 80]} lines={3} until={56} />
      </div>
    </>
  );
}

const Disclaimer = ({ p, f }: SceneProps) => (
  <Left>
    <div style={rise(f)}>
      <Eyebrow>{p.eyebrow}</Eyebrow>
    </div>
    <div style={{ height: 40 }} />
    <div style={rise(f, 5)}>
      <Text font="Geist" sizes={[84, 72, 62]} width={1150} lines={5}>{p.disclaimer ?? ""}</Text>
    </div>
  </Left>
);

/** All repos in two columns; `at` is highlighted. */
function List({ p, f, at, eyebrow, fresh }: SceneProps & { at: number | null; eyebrow: string; fresh: boolean }) {
  const half = Math.ceil(p.repos.length / 2);
  return (
    <div style={{ position: "absolute", left: 90, top: 80 }}>
      <Eyebrow>{eyebrow}</Eyebrow>
      <div style={{ display: "flex", gap: 40, marginTop: 44 }}>
        {[p.repos.slice(0, half), p.repos.slice(half)].map((col, c) => (
          <div key={c} style={{ width: 610, display: "flex", flexDirection: "column", gap: 26 }}>
            {col.map((r, j) => {
              const i = c * half + j;
              const on = at === i;
              const s = fresh ? pop(f, i * 3) : 1;
              const lift = on ? ease(f, 0, 10) : 0;
              return (
                <div key={i} style={{ position: "relative", height: 142, padding: 2, boxSizing: "border-box", borderRadius: 24, backgroundImage: on ? GRAD : undefined, background: on ? undefined : w(0.08), opacity: Math.min(1, s * 1.4) * (at === null || on ? 1 : 0.5), transform: `translateY(${(1 - s) * 60}px) scale(${1 + 0.03 * lift})` }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 22, height: 138, boxSizing: "border-box", padding: "0 24px", borderRadius: 22, background: "#0D0D13" }}>
                    <Avatar src={r.avatar} label={r.name} size={82} />
                    <div>
                      <Text font="Geist" sizes={[40, 34, 28]} width={450} lines={1}>{r.name}</Text>
                      <Text font="Inter" sizes={[23, 21]} width={450} lines={2} style={{ color: w(0.64), lineHeight: 1.3 }}>{r.short}</Text>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/** The chapter's hook, word by word as it is said. */
function Problem({ p, beat, f, repo }: SceneProps & { repo: number }) {
  const at = p.words.findIndex((x) => x.line === beat.line);
  const words: Word[] = p.words.filter((x) => x.line === beat.line);
  const now = beat.from + f;
  const size = words.length > 14 ? 88 : 108;
  return (
    <Left>
      <Eyebrow>{`NUMBER ${repo + 1} OF ${p.repos.length}`}</Eyebrow>
      <div style={{ display: "flex", flexWrap: "wrap", columnGap: size * 0.25, marginTop: 40, fontFamily: "Geist", fontSize: size, lineHeight: 1.1, letterSpacing: "-.045em", color: W }}>
        {words.map((x, i) => {
          const s = ease(now, x.from - 2, x.from + 6);
          const on = now >= x.from && now < (words[i + 1]?.from ?? Infinity);
          return (
            <span key={at + i} style={{ display: "inline-block", opacity: 0.14 + 0.86 * s, transform: `translateY(${(1 - s) * 14}px)` }}>
              {on ? <Grad>{x.text}</Grad> : x.text}
            </span>
          );
        })}
      </div>
    </Left>
  );
}

const Chapter = ({ r, f, no }: { r: MotionRepo; f: number; no: number }) => (
  <Left>
    <div style={{ display: "flex", alignItems: "center", gap: 40 }}>
      <div style={{ fontFamily: "Geist", fontSize: 280, lineHeight: 1, letterSpacing: "-.06em", transform: `scale(${pop(f)})`, transformOrigin: "0 80%" }}>
        <Grad>{no}</Grad>
      </div>
      <div style={{ transform: `scale(${pop(f, 4)})` }}>
        <Avatar src={r.avatar} label={r.name} size={150} />
      </div>
    </div>
    <div style={{ marginTop: 30, ...rise(f, 5) }}>
      <Text font="Geist" sizes={[150, 128, 108, 90, 74]} width={1180} lines={2}>{r.name}</Text>
    </div>
    <div style={{ marginTop: 20, ...rise(f, 10) }}>
      <Text font="Inter" sizes={[44, 40, 36]} width={1150} lines={2} style={{ color: w(0.72) }}>{r.short}</Text>
    </div>
  </Left>
);

/** Without a picture: what it is, large. */
const Point = ({ r, f }: { r: MotionRepo; f: number }) => (
  <Left>
    <div style={{ display: "flex", alignItems: "center", gap: 30, ...rise(f) }}>
      <Avatar src={r.avatar} label={r.name} size={100} />
      <Text font="Mono" sizes={[38, 32, 26]} width={1000} lines={1} style={{ color: w(0.64) }}>{`${r.owner}/${r.name}`}</Text>
    </div>
    <div style={{ marginTop: 44, ...rise(f, 5) }}>
      <Text font="Geist" sizes={[100, 88, 76, 66]} width={1150} lines={4}>{r.short}</Text>
    </div>
  </Left>
);

const FW = 1500;
const FH = 800;
const BAR = 66;

/** A screenshot in the browser with a slow move towards its content. */
function Shot({ r, pic, first, f, len }: { r: MotionRepo; pic: Pic; first: boolean; f: number; len: number }) {
  const page = Math.abs(pic.width / pic.height / (16 / 9) - 1) < 0.12;
  const view = FH - BAR;
  const k = ease(f, 8, Math.max(40, len * 0.8));
  const z = page ? 1 + 0.22 * k : 1 + 0.06 * k;
  // Towards the repo's "About" box on its page, the middle of the page otherwise.
  const origin = page ? (first ? "88% 38%" : "0% 30%") : "50% 50%";
  const c = ease(f, 14, 56);
  return (
    <div style={{ position: "absolute", left: 108, top: 46 }}>
      <BrowserFrame url={repoUrl(r)} width={FW} height={FH} bar={BAR}>
        <Img src={staticFile(pic.src)} style={{ width: FW, height: page ? (FW * pic.height) / pic.width : view, objectFit: "contain", transform: `scale(${z})`, transformOrigin: origin, opacity: ease(f, 0, 8, 0.2, 1) }} />
      </BrowserFrame>
      {page && first ? <Cursor x={700 + 400 * c} y={760 - 330 * c} click={linear(f, 58, 76)} /> : null}
    </div>
  );
}

/** The README, moved to the block that backs the line; the block is then marked. */
function Quote({ r, block, f }: { r: MotionRepo; block: number; f: number }) {
  const m = r.readme!;
  const b = m.boxes[block];
  const view = FH - BAR;
  const base = FW / m.width;
  const k = ease(f, 10, 48);
  // Only short blocks are zoomed further; a full-width one would lose its first letters.
  const close = b.w * base < FW * 0.62 ? Math.min(1.5, (FW - 140) / (b.w * base), (view - 120) / (b.h * base)) : 1;
  const z = base * (1 + (Math.max(1, close) - 1) * k);
  const hold = (v: number, size: number, box: number) => Math.min(0, Math.max(box - size, v));
  // It scrolls the last stretch, however far down the block is.
  const target = b.h * z > view - 60 ? b.y : b.y + b.h / 2 - view / 2 / z;
  const ty = hold(-(target - (1 - k) * 260) * z, m.height * z, view);
  const tx = hold(FW / 2 - (b.x + b.w / 2) * z, m.width * z, FW);
  const mark = ease(f, 50, 76);
  const tip = { x: tx + (b.x + b.w * 0.32) * z, y: Math.min(BAR + ty + (b.y + b.h) * z, FH - 60) };
  const c = ease(f, 18, 52);
  return (
    <div style={{ position: "absolute", left: 108, top: 46 }}>
      <BrowserFrame url={`${repoUrl(r)}#readme`} width={FW} height={FH} bar={BAR}>
        <div style={{ position: "absolute", width: m.width, height: m.height, transformOrigin: "0 0", transform: `translate(${tx}px,${ty}px) scale(${z})` }}>
          <Img src={staticFile(m.src)} style={{ width: m.width, height: m.height, display: "block" }} />
          <div style={{ position: "absolute", left: b.x - 9, top: b.y - 5, width: b.w + 18, height: b.h + 10, borderRadius: 8, backgroundImage: GRAD, opacity: 0.26, transformOrigin: "0 0", transform: `scaleX(${mark})` }} />
          <div style={{ position: "absolute", left: b.x - 9, top: b.y - 5, width: b.w + 18, height: b.h + 10, boxSizing: "border-box", borderRadius: 8, border: "2px solid #FD26FE", opacity: mark }} />
        </div>
      </BrowserFrame>
      <Cursor x={1380 + (tip.x - 1380) * c} y={770 + (tip.y - 770) * c} click={linear(f, 50, 66)} />
    </div>
  );
}

function PriceScene({ r, f }: { r: MotionRepo; f: number }) {
  const x = r.price!;
  return (
    <div style={{ position: "absolute", left: 110, top: 120 }}>
      <Eyebrow>WHAT THE PAID APP COSTS</Eyebrow>
      <div style={{ marginTop: 40, ...rise(f) }}>
        <Text font="Geist" sizes={[96, 80, 66]} width={1400} lines={1}>{x.name}</Text>
      </div>
      <div style={{ marginTop: 40, fontFamily: "Geist", fontSize: 280, lineHeight: 1.1, letterSpacing: "-.05em", fontVariantNumeric: "tabular-nums", transform: `scale(${1 + 0.05 * Math.sin(Math.min(1, linear(f, 34, 48)) * Math.PI)})`, transformOrigin: "0 60%" }}>
        <Grad>{counted(x.month, ease(f, 6, 40))}</Grad>
      </div>
      <div style={{ fontFamily: "Inter", fontSize: 48, color: w(0.72), ...rise(f, 12) }}>{`${x.from ? "a month and up" : "a month"} for one person${x.annual ? ", billed annually" : ""}`}</div>
      <div style={{ marginTop: 50, fontFamily: "Mono", fontSize: 26, color: w(0.5) }}>{`Source: ${x.source}`}</div>
    </div>
  );
}

/** Paid on the left, open source on the right. The amount is a verified one, with its source. */
function Split({ r, f }: { r: MotionRepo; f: number }) {
  const x = r.price!;
  const a = ease(f, 0, 18);
  const b = ease(f, 18, 38);
  const side = { position: "absolute", top: 0, bottom: 0, width: 960, boxSizing: "border-box", padding: "110px 90px" } as const;
  const huge = { fontFamily: "Geist", fontSize: 220, letterSpacing: "-.05em", lineHeight: 1.1, marginTop: 64, color: W, fontVariantNumeric: "tabular-nums", whiteSpace: "pre" } as const;
  return (
    <>
      <div style={{ ...side, left: 0, transform: `translateX(${(a - 1) * 960}px)` }}>
        <Eyebrow>PAID</Eyebrow>
        <div style={{ marginTop: 26 }}>
          <Text font="Geist" sizes={[84, 72, 60, 50]} width={780} lines={1}>{x.name}</Text>
        </div>
        <div style={{ ...huge, fontSize: x.year.length > 6 ? 180 : 220 }}>{counted(x.year, ease(f, 8, 44))}</div>
        <Text font="Inter" sizes={[44, 38, 34]} width={800} lines={2} style={{ color: w(0.72) }}>{`a year for one person, ${x.from ? "from " : ""}${x.month} a month${x.annual ? ", billed annually" : ""}`}</Text>
        <div style={{ marginTop: 36, fontFamily: "Mono", fontSize: 25, color: w(0.5) }}>{`Source: ${x.source}`}</div>
      </div>
      <div style={{ ...side, left: 960, background: w(0.03), transform: `translateX(${(1 - b) * 960}px)` }}>
        <Eyebrow>OPEN SOURCE</Eyebrow>
        <div style={{ marginTop: 26 }}>
          <Text font="Geist" sizes={[84, 72, 60, 50]} width={780} lines={1}>{r.name}</Text>
        </div>
        <div style={huge}>
          <Grad>Free</Grad>
        </div>
        <Text font="Inter" sizes={[44, 38, 34]} width={600} lines={2} style={{ color: w(0.72) }}>{r.licence ? `${r.licence} licence` : "code on GitHub"}</Text>
      </div>
      <div style={{ position: "absolute", left: 957, top: 0, width: 6, height: 1080, transformOrigin: "0 0", transform: `scaleY(${b})`, background: "linear-gradient(#049DFF,#612BFB,#FD26FE)" }} />
    </>
  );
}

function Command({ r, f }: { r: MotionRepo; f: number }) {
  const text = r.command ?? "";
  const shown = Math.round(linear(f, 12, 12 + Math.min(50, text.length * 1.4), 0, text.length));
  return (
    <div style={{ position: "absolute", left: 110, top: 150 }}>
      <Eyebrow>TRY IT YOURSELF</Eyebrow>
      <div style={{ marginTop: 40, ...rise(f) }}>
        <Text font="Geist" sizes={[90, 76, 62]} width={1400} lines={1}>{r.name}</Text>
      </div>
      <div style={{ marginTop: 54, width: 1480, borderRadius: 28, border: `1px solid ${w(0.16)}`, background: "#0D0D13", ...rise(f, 4) }}>
        <div style={{ display: "flex", gap: 14, padding: "26px 34px", borderBottom: `1px solid ${w(0.1)}` }}>
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ width: 18, height: 18, borderRadius: 9, background: w(0.2) }} />
          ))}
        </div>
        <div style={{ display: "flex", gap: 30, padding: "54px 50px", fontFamily: "Mono", fontSize: text.length > 60 ? 38 : 48, lineHeight: 1.45, color: W }}>
          <Grad>$</Grad>
          <div style={{ wordBreak: "break-word" }}>
            {text.slice(0, shown)}
            <span style={{ display: "inline-block", width: 22, height: 44, verticalAlign: "-8px", background: w(Math.floor(f / 15) % 2 && shown === text.length ? 0 : 0.8) }} />
            <span style={{ opacity: 0 }}>{text.slice(shown)}</span>
          </div>
        </div>
      </div>
      <div style={{ marginTop: 40, fontFamily: "Inter", fontSize: 32, color: w(0.5) }}>From the project&apos;s README. The link is in the description.</div>
    </div>
  );
}

function Stats({ r, f }: { r: MotionRepo; f: number }) {
  const cells: [string, string, boolean][] = [
    [compactNumber(r.stars), "GitHub stars", false],
    ...(r.gained > 0 ? ([[`+${compactNumber(r.gained)}`, "in the last 7 days", true]] as [string, string, boolean][]) : []),
    ...(r.language ? ([[r.language, "main language", false]] as [string, string, boolean][]) : []),
    ...(r.licence ? ([[r.licence, "licence", false]] as [string, string, boolean][]) : []),
  ];
  return (
    <div style={{ position: "absolute", left: 110, top: 90 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 30 }}>
        <Avatar src={r.avatar} label={r.name} size={92} />
        <Text font="Geist" sizes={[60, 50, 42, 34]} width={1330} lines={1}>{`${r.owner}/${r.name}`}</Text>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 34, width: 1480, marginTop: 60 }}>
        {cells.map(([v, label, on], i) => {
          const s = pop(f, 4 + i * 6);
          const value = i < 2 ? counted(v, ease(f, 4 + i * 6, 40 + i * 6)) : v;
          return (
            <div key={label} style={{ width: 720, height: 280, boxSizing: "border-box", padding: "38px 46px", borderRadius: 28, border: `1px solid ${w(0.12)}`, background: w(0.03), opacity: Math.min(1, s * 1.4), transform: `translateY(${(1 - s) * 60}px)` }}>
              {on ? (
                <div style={{ fontFamily: "Geist", fontSize: 120, lineHeight: 1.15, letterSpacing: "-.045em" }}>
                  <Grad>{value}</Grad>
                </div>
              ) : (
                <Text font="Geist" sizes={i === 0 ? [120] : [120, 96, 76, 58, 44]} width={620} lines={1} style={{ lineHeight: 1.15 }}>{value}</Text>
              )}
              <div style={{ fontFamily: "Inter", fontSize: 34, color: w(0.64) }}>{label}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const Rehook = ({ p, f, target }: SceneProps & { target: number }) => (
  <Left>
    <Eyebrow>STILL TO COME</Eyebrow>
    <div style={{ display: "flex", alignItems: "flex-end", gap: 50, marginTop: 20 }}>
      <div style={{ fontFamily: "Geist", fontSize: 480, lineHeight: 0.95, letterSpacing: "-.06em", transform: `scale(${pop(f)})`, transformOrigin: "0 80%" }}>
        <Grad>{target + 1}</Grad>
      </div>
      <div style={{ paddingBottom: 60, ...rise(f, 16) }}>
        <div style={{ fontFamily: "Geist", fontSize: 88, letterSpacing: "-.04em", color: W }}>{`${counted(compactNumber(p.repos[target].stars), ease(f, 16, 46))} stars`}</div>
        <div style={{ fontFamily: "Inter", fontSize: 42, color: w(0.72) }}>the fewest of the ones to come</div>
      </div>
    </div>
  </Left>
);

function Cta({ p, f, at }: SceneProps & { at: number }) {
  const [eyebrow, marked, sub] = [
    ["YOUR TURN", "Which one will you [[try first?]]", "Tell us in the comments."],
    ["EVERY HOUR, FREE", `[[${p.host}]]`, "What is trending on GitHub right now."],
    ["BUILT SOMETHING?", "[[Promote it]] on GitRepos", p.promote],
    ["EVERY SUNDAY", "A new video [[every week]]", `Subscribe: @${p.handle}`],
  ][Math.min(at, 3)];
  return (
    <Left>
      <div style={{ display: "flex", alignItems: "center", gap: 26, ...rise(f) }}>
        <Img src={staticFile(p.logo)} style={{ width: 84, height: 84, borderRadius: 24 }} />
        <Eyebrow>{eyebrow}</Eyebrow>
      </div>
      <div style={{ height: 40 }} />
      <Headline marked={marked} f={f} width={1180} sizes={[140, 124, 108, 92]} lines={3} until={30} />
      <div style={{ marginTop: 36, ...rise(f, 12) }}>
        <Text font="Inter" sizes={[46, 40, 34]} width={1150} lines={1} style={{ color: w(0.72) }}>{sub}</Text>
      </div>
    </Left>
  );
}

// ---------------------------------------------------------------------------
// Teaser (1080×1920): text stays clear of the apps' buttons and of the lowest part
// ---------------------------------------------------------------------------

const Tall = ({ children }: { children: ReactNode }) => <div style={{ position: "absolute", left: 70, top: 190, width: 920 }}>{children}</div>;

function TallScene({ p, beat, f, len }: SceneProps) {
  const v = beat.visual;
  if (v.kind === "claim")
    return (
      <Tall>
        <Eyebrow>{p.eyebrow}</Eyebrow>
        <div style={{ height: 50 }} />
        <Headline marked={p.claim} f={f} width={920} sizes={[150, 134, 118, 102, 88]} lines={5} until={44} />
        {p.disclaimer ? (
          <div style={{ marginTop: 44 }}>
            <Text font="Inter" sizes={[34, 30]} width={900} lines={3} style={{ color: w(0.72) }}>{p.disclaimer}</Text>
          </div>
        ) : null}
      </Tall>
    );
  if (!("repo" in v))
    return (
      <Tall>
        <Img src={staticFile(p.logo)} style={{ width: 140, height: 140, borderRadius: 38, transform: `scale(${pop(f)})` }} />
        <div style={{ height: 50 }} />
        <Headline marked="Full video on [[YouTube]]" f={f} width={920} sizes={[140, 124]} lines={3} until={30} />
        <div style={{ marginTop: 40, ...rise(f, 14) }}>
          <Text font="Mono" sizes={[60, 50, 42]} width={920} lines={1} style={{ color: w(0.8) }}>{`@${p.handle}`}</Text>
        </div>
      </Tall>
    );
  const r = p.repos[v.repo];
  // The second beat of a line shows the next picture; the name stays.
  const g = beat.k ? 60 : f;
  const pic = r.shots[(beat.k + (r.shots.length > 2 ? 2 : 0)) % Math.max(1, r.shots.length)] as Pic | undefined;
  const z = 1 + 0.16 * ease(f, 6, Math.max(40, len * 0.85));
  return (
    <Tall>
      <div style={{ display: "flex", alignItems: "center", gap: 32 }}>
        <div style={{ fontFamily: "Geist", fontSize: 190, lineHeight: 1, letterSpacing: "-.06em", transform: `scale(${pop(g)})` }}>
          <Grad>{v.repo + 1}</Grad>
        </div>
        <Avatar src={r.avatar} label={r.name} size={116} />
      </div>
      <div style={{ marginTop: 16, ...rise(g, 4) }}>
        <Text font="Geist" sizes={[104, 90, 76, 62]} width={920} lines={1}>{r.name}</Text>
      </div>
      <div style={{ marginTop: 14, ...rise(g, 8) }}>
        <Text font="Inter" sizes={[40, 36]} width={900} lines={2} style={{ color: w(0.72) }}>{r.short}</Text>
      </div>
      {pic ? (
        <div style={{ position: "absolute", top: 470, left: 0, opacity: ease(f, 0, 10, 0.2, 1) }}>
          <BrowserFrame url={repoUrl(r)} width={916} height={440} bar={50}>
            <Img src={staticFile(pic.src)} style={{ width: 916, height: 390, objectFit: "cover", objectPosition: "top", transform: `scale(${z})`, transformOrigin: "50% 20%" }} />
          </BrowserFrame>
        </div>
      ) : null}
    </Tall>
  );
}

export function Scene(x: SceneProps) {
  const { p, beat, f, len } = x;
  if (p.tall) return <TallScene {...x} />;
  const v = beat.visual;
  const r = "repo" in v ? p.repos[v.repo] : null;
  switch (v.kind) {
    case "claim":
      return <Claim {...x} />;
    case "disclaimer":
      return <Disclaimer {...x} />;
    case "picked":
      return <List {...x} at={null} eyebrow={p.eyebrow} fresh={beat.k === 0} />;
    case "recap":
      return <List {...x} at={v.at} eyebrow="RECAP" fresh={v.at === null && beat.k === 0} />;
    case "problem":
      return <Problem {...x} repo={v.repo} />;
    case "chapter":
      return <Chapter r={r!} f={f} no={v.repo + 1} />;
    case "point":
      return <Point r={r!} f={f} />;
    case "shot":
      return <Shot r={r!} pic={r!.shots[v.shot]} first={v.shot === 0} f={f} len={len} />;
    case "quote":
      return <Quote r={r!} block={v.block} f={f} />;
    case "price":
      return <PriceScene r={r!} f={f} />;
    case "split":
      return <Split r={r!} f={f} />;
    case "command":
      return <Command r={r!} f={f} />;
    case "stats":
      return <Stats r={r!} f={f} />;
    case "rehook":
      return <Rehook {...x} target={v.target} />;
    case "cta":
      return <Cta {...x} at={v.at} />;
  }
}
