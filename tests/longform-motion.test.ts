/** The cat's mouth and blinks, and what the Remotion composition is given. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LONGFORM } from "@/lib/longform/config";
import { blinks, cueErrors, eyesAt, MOUTHS, mouthTrack } from "@/lib/longform/lipsync";
import { motionProps, shownAmounts, teaserScript } from "@/lib/longform/motion-data";
import { Mascot } from "@/lib/longform/motion/mascot";
import { beatAt } from "@/lib/longform/motion/video";
import { counted } from "@/lib/longform/motion/ui";
import { evenTimings, facts, makeScript, price } from "./longform-fixture";

const draw = (props: Parameters<typeof Mascot>[0]) => renderToStaticMarkup(createElement(Mascot, props));

describe("lip sync", () => {
  it("every shape of Rhubarb, A to H and X, has its own mouth", () => {
    expect(MOUTHS.join("")).toBe("ABCDEFGHX");
    expect(new Set(MOUTHS.map((mouth) => draw({ mouth }))).size).toBe(9);
  });
  it("one mouth per frame, at rest where nothing is said", () => {
    const cues = [{ start: 0, end: 0.1, value: "X" }, { start: 0.1, end: 0.2, value: "D" }, { start: 0.3, end: 0.4, value: "F" }];
    // 30 frames a second, looked at in the middle of each frame.
    expect(mouthTrack(cues, 15)).toBe("XXXDDDXXXFFFXXX");
    expect(mouthTrack([], 3)).toBe("XXX");
  });
  it("refuses unknown shapes, overlaps, a wrong length and silence", () => {
    const ok = [{ start: 0, end: 1, value: "A" }, { start: 1, end: 2, value: "X" }];
    expect(cueErrors(ok, 2)).toEqual([]);
    expect(cueErrors([], 2)).toEqual(["Rhubarb found no mouth cues"]);
    expect(cueErrors(undefined, 2)).toHaveLength(1);
    expect(cueErrors([{ ...ok[0], value: "Q" }, ok[1]], 2)[0]).toContain('"Q"');
    expect(cueErrors([ok[0], { ...ok[1], start: 0.5 }], 2)[0]).toContain("overlap");
    expect(cueErrors(ok, 9)[0]).toContain("end at 2.0 s");
    expect(cueErrors([{ start: 0, end: 2, value: "X" }], 2)[0]).toContain("never moves");
  });
  it("blinks 2 to 6 s apart, the same every time", () => {
    const at = blinks(21_600, 7);
    expect(at).toEqual(blinks(21_600, 7));
    expect(at).not.toEqual(blinks(21_600, 8));
    expect(at.slice(1).every((x, i) => x - at[i] >= 60 && x - at[i] <= 180)).toBe(true);
    expect([eyesAt(at[3], at), eyesAt(at[3] + 2, at), eyesAt(at[3] + 20, at)]).toEqual([0, 0.45, 1]);
  });
  it("the cat only uses the three brand colours", () => {
    const all = MOUTHS.flatMap((mouth) => (["rest", "point", "wave", "surprised"] as const).map((gesture) => draw({ mouth, gesture }))).join("");
    expect(new Set(all.match(/#[0-9A-F]{6}\b/gi))).toEqual(new Set(["#07070B", "#FAFAFA", "#049DFF", "#612BFB", "#FD26FE"]));
  });
});

describe("what the video is given", () => {
  const files = (n: number) => Array.from({ length: n }, () => ({ avatar: null, shots: [], readme: null }));
  const props = async (tall: boolean) => {
    const tools = ["Notion", "Slack", "Figma"];
    const full = await makeScript("alternatives", Array.from({ length: 7 }, (_, i) => facts(i + 1, i < 3 ? { price: price(tools[i], 10 + 2 * i), replaces: { tool: tools[i], quote: "" } } : {})));
    const script = tall ? teaserScript(full) : full;
    const timings = evenTimings(script.segments.flatMap((x) => x.lines).length, 7);
    return { full, p: motionProps({ script, tall, timings, cues: [], quiet: [], files: files(7), pronounce: LONGFORM.pronounce, logo: "logo.png", handle: "x" }) };
  };
  it("shows only verified amounts, with source and date", async () => {
    const { full, p } = await props(false);
    expect(shownAmounts(p)).toEqual([`$${full.total}`, "$10", "$120", "$12", "$144", "$14", "$168"]);
    expect(p.repos[0].price).toMatchObject({ name: "Notion Plus", source: "notion.example, 2027-01-02" });
    expect(p.mouths).toHaveLength(p.total);
  });
  it("counters end on the exact text", () => {
    expect([counted("$1,020.50 a year", 1), counted("$1,020.50 a year", 0.5), counted("about 86,000 stars", 0)]).toEqual(["$1,020.50 a year", "$510 a year", "about 0 stars"]);
  });
  it("the teaser keeps its text: hook, the top 3, where to watch", async () => {
    const { full, p } = await props(true);
    expect(p.claim).toBe(full.headline);
    expect(p.words.map((x) => x.text).join(" ")).toBe(full.teaser.map((l) => l.text).join(" "));
    expect([...new Set(p.beats.map((b) => b.visual.kind))]).toEqual(["claim", "point", "cta"]);
    expect(p.beats.flatMap((b) => ("repo" in b.visual ? [b.visual.repo] : [])).filter((x, i, all) => x !== all[i - 1])).toEqual([0, 1, 2]);
  });
  it("finds the beat of every frame", async () => {
    const { p } = await props(false);
    for (let f = 0; f < p.total; f += 37) {
      const b = p.beats[beatAt(p.beats, f)];
      expect(f >= b.from && f < b.to).toBe(true);
    }
  });
});
