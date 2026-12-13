/**
 * Text fitting for the carousel slides (pure, tested). Satori can't measure text for us, so this
 * estimates advance widths per character class — deliberately a little wide, so an estimate that
 * fits really fits — and breaks text into explicit lines. Each line is then rendered on its own
 * (no wrapping by the renderer), which makes the line count, and so the layout, deterministic.
 *
 * Strategy: try each size of a ladder (largest first) until the text fits in maxLines; at the
 * smallest size, clamp to maxLines and end with "…" at a word boundary.
 */

export type FontKind = "display" | "body" | "mono";

/** Width in em of one character. JetBrains Mono is exactly 0.6em for every glyph. */
function charEm(ch: string, kind: FontKind): number {
  if (kind === "mono") return 0.6;
  let em: number;
  if (ch === " ") em = 0.27;
  else if ("iljI.,:;'|!·`".includes(ch)) em = 0.3;
  else if ("frt()[]{}\"-–/\\".includes(ch)) em = 0.4;
  else if ("mwMW@%&".includes(ch)) em = 0.9;
  else if (ch === "—" || ch === "…") em = 0.9;
  else if (/[A-Z]/.test(ch)) em = 0.68;
  else if (/[0-9]/.test(ch)) em = 0.6;
  else em = 0.56;
  // Geist 600 at display sizes is a touch wider than Inter 400.
  return kind === "display" ? em * 1.04 : em;
}

/** Estimated width in px; letterSpacing in em (negative for tight display type). */
export function measure(text: string, kind: FontKind, size: number, letterSpacing = 0): number {
  let em = 0;
  for (const ch of text) em += charEm(ch, kind) + letterSpacing;
  return em * size;
}

export interface FitOptions {
  kind: FontKind;
  /** Font sizes to try, largest first. */
  sizes: readonly number[];
  maxWidth: number;
  maxLines: number;
  letterSpacing?: number;
  /** Extra break points inside long tokens (e.g. "/" and "-" for repo names). */
  breakAfter?: readonly string[];
}

export interface Fitted {
  size: number;
  lines: string[];
  /** True when text had to be cut. */
  clipped: boolean;
}

/** Splits a token that is wider than the line at preferred break characters, else hard. */
function splitToken(tok: string, fits: (s: string) => boolean, breakAfter: readonly string[]): string[] {
  const parts: string[] = [];
  let rest = tok;
  while (rest && !fits(rest)) {
    let cut = -1;
    for (let i = rest.length - 1; i > 0; i--) {
      if (breakAfter.includes(rest[i - 1]) && fits(rest.slice(0, i))) {
        cut = i;
        break;
      }
    }
    if (cut < 0) {
      cut = 1;
      while (cut < rest.length && fits(rest.slice(0, cut + 1))) cut++;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Greedy word wrap at one size. Words are joined with spaces; split tokens join with nothing. */
export function wrap(text: string, kind: FontKind, size: number, maxWidth: number, letterSpacing = 0, breakAfter: readonly string[] = []): string[] {
  const fits = (s: string) => measure(s, kind, size, letterSpacing) <= maxWidth;
  const lines: string[] = [];
  let line = "";
  for (const word of text.replace(/\s+/g, " ").trim().split(" ")) {
    if (!word) continue;
    const candidate = line ? `${line} ${word}` : word;
    if (fits(candidate)) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    if (fits(word)) line = word;
    else {
      const pieces = splitToken(word, fits, breakAfter);
      lines.push(...pieces.slice(0, -1));
      line = pieces[pieces.length - 1];
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function fitText(text: string, o: FitOptions): Fitted {
  const ls = o.letterSpacing ?? 0;
  const ba = o.breakAfter ?? [];
  for (const size of o.sizes) {
    const lines = wrap(text, o.kind, size, o.maxWidth, ls, ba);
    if (lines.length <= o.maxLines) return { size, lines, clipped: false };
  }
  const size = o.sizes[o.sizes.length - 1];
  const lines = wrap(text, o.kind, size, o.maxWidth, ls, ba).slice(0, o.maxLines);
  // Make room for the ellipsis on the last line, cutting at a word boundary when possible.
  let last = lines[lines.length - 1] ?? "";
  const fits = (s: string) => measure(s, o.kind, size, ls) <= o.maxWidth;
  while (last && !fits(`${last}…`)) {
    const sp = last.lastIndexOf(" ");
    last = sp > 0 ? last.slice(0, sp) : last.slice(0, -1);
  }
  lines[lines.length - 1] = `${last.replace(/[\s,;:.\-–—]+$/, "")}…`;
  return { size, lines, clipped: true };
}

/**
 * Headline with [[gradient]] markers: fits the plain text, then maps each line back to segments
 * so gradient words keep their style across line breaks.
 */
export interface Segment {
  text: string;
  accent: boolean;
}

export function parseMarked(s: string): Segment[] {
  const out: Segment[] = [];
  const re = /\[\[([^\]]+)\]\]/g;
  let i = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > i) out.push({ text: s.slice(i, m.index), accent: false });
    out.push({ text: m[1], accent: true });
    i = m.index + m[0].length;
  }
  if (i < s.length) out.push({ text: s.slice(i), accent: false });
  return out;
}

/**
 * Splits fitted lines back into styled runs: neighbouring words with the same style on a line
 * become one run, so a gradient phrase ("worth a look") gets one continuous gradient.
 */
export function segmentLines(marked: string, lines: readonly string[]): Segment[][] {
  const words: Segment[] = [];
  for (const seg of parseMarked(marked)) for (const w of seg.text.split(/\s+/).filter(Boolean)) words.push({ text: w, accent: seg.accent });
  let wi = 0;
  return lines.map((line) => {
    const row: Segment[] = [];
    for (const w of line.split(" ")) {
      const accent = words[wi]?.accent ?? false;
      wi++;
      const prev = row[row.length - 1];
      if (prev && prev.accent === accent) prev.text += ` ${w}`;
      else row.push({ text: w, accent });
    }
    return row;
  });
}
