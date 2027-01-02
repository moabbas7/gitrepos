/**
 * The teaser must be 30–45 s long. The voice already reads it as slowly or quickly as it may, so when it
 * still misses, a line is added or dropped and it is voiced again. Only lines the script's checks already
 * cover are added: a repo's name and short description (as in the recap), or where to watch. Pure.
 */
import { SITE_NAME } from "@/lib/site";
import { NUM, type Line, type Script } from "./script";
import { TEASER_SEC, timingErrors, type Timings, type VoiceTrack } from "./timeline";

/** How many times the teaser may be voiced again. */
export const TEASER_TRIES = 3;
export const TEASER_EXTRA = `Full video on YouTube: ${SITE_NAME}.`;

const wordsOf = (lines: readonly Line[]) => lines.reduce((n, l) => n + l.text.split(/\s+/).filter(Boolean).length, 0);
const repoLine = (s: Pick<Script, "repos">, i: number): Line => ({ text: `${NUM[i + 1] ?? i + 1}. ${s.repos[i].name}: ${s.repos[i].short}.`, show: "repo" });

/**
 * The teaser with the next-best line added (too short) or the lowest-ranked line dropped (too long), as
 * many as it takes by the voice's pace this time, at least one. Null: it fits, or nothing can be changed.
 */
export function fitTeaser(s: Pick<Script, "teaser" | "repos">, total: number, range: { min: number; max: number } = TEASER_SEC): { lines: Line[]; change: string } | null {
  if (total >= range.min && total <= range.max) return null;
  const lines = [...s.teaser];
  const perWord = total / Math.max(wordsOf(lines), 1);
  const estimate = () => perWord * wordsOf(lines);
  const shown = () => lines.filter((l) => l.show === "repo").length;
  const added: string[] = [];
  const dropped: string[] = [];
  if (total < range.min) {
    do {
      const n = shown();
      if (n < s.repos.length) {
        // Repo lines stay in the script's order, right after the hook.
        lines.splice(1 + n, 0, repoLine(s, n));
        added.push(s.repos[n].name);
      } else if (!lines.some((l) => l.text === TEASER_EXTRA)) {
        lines.push({ text: TEASER_EXTRA, show: "cta" });
        added.push("where to watch");
      } else break;
    } while (estimate() < range.min + 1);
  } else {
    do {
      const extra = lines.findIndex((l) => l.text === TEASER_EXTRA);
      const n = shown();
      if (extra >= 0) {
        lines.splice(extra, 1);
        dropped.push("where to watch");
      } else if (n > 1) {
        const [gone] = lines.splice(n, 1);
        dropped.push(gone.text.replace(/^\w+\. /, "").split(":")[0]);
      } else break;
    } while (estimate() > range.max - 1);
  }
  if (!added.length && !dropped.length) return null;
  return { lines, change: added.length ? `added ${added.join(", ")}` : `dropped ${dropped.join(", ")}` };
}

export type TeaserStep =
  | { kind: "ok" }
  /** Voice the teaser again with these lines. */
  | { kind: "again"; lines: Line[]; note: string }
  /** The main video goes out without a teaser. */
  | { kind: "skip"; reason: string };

/** What to do with the teaser the voice made, after `tries` voicings again. */
export function teaserStep(s: Pick<Script, "teaser" | "repos">, t: Timings, track: VoiceTrack, tries: number): TeaserStep {
  const bad = timingErrors(t, track);
  if (!bad.length) return { kind: "ok" };
  const lengthOnly = bad.every((e) => e.startsWith(`${track.name} is `));
  const next = lengthOnly && tries < TEASER_TRIES ? fitTeaser(s, t.total, track) : null;
  if (next) return { kind: "again", lines: next.lines, note: `the teaser is ${Math.round(t.total)} s (${track.min}–${track.max} allowed): ${next.change}, voiced again (try ${tries + 1} of ${TEASER_TRIES})` };
  const why = tries >= TEASER_TRIES && lengthOnly ? ` after ${TEASER_TRIES} tries` : lengthOnly ? ", no line left to add or drop" : "";
  return { kind: "skip", reason: `the teaser voiceover is not right${why}: ${bad.join("; ")}` };
}
