/** Text fitting in the browser, with the real fonts. */
export interface FitOptions {
  font: "Geist" | "Inter" | "Mono";
  sizes: readonly number[];
  width: number;
  lines: number;
  /** In em. */
  tracking?: number;
}
export interface Fit {
  size: number;
  lines: string[];
}

let canvas: CanvasRenderingContext2D | null = null;
const cache = new Map<string, Fit>();

function wrap(text: string, size: number, o: FitOptions): string[] | null {
  canvas ??= document.createElement("canvas").getContext("2d")!;
  canvas.font = `${size}px ${o.font}`;
  const wide = (s: string) => canvas!.measureText(s).width + s.length * size * (o.tracking ?? 0);
  // Long names may break after a dash, dot, slash or underscore.
  const parts = text.split(/\s+/).flatMap((w) => (wide(w) <= o.width ? [` ${w}`] : (` ${w}`.match(/[^\-_./@:]+[\-_./@:]*|[\-_./@:]+/g) ?? [w])));
  const out: string[] = [];
  let cur = "";
  for (const p of parts) {
    if (cur && wide((cur + p).trim()) > o.width) {
      out.push(cur.trim());
      cur = p;
    } else cur += p;
  }
  out.push(cur.trim());
  return out.every((l) => wide(l) <= o.width) ? out : null;
}

/** The largest size at which the text fits; at the smallest it is cut with an ellipsis. */
export function fit(text: string, o: FitOptions): Fit {
  const key = JSON.stringify([text, o]);
  let r = cache.get(key);
  if (!r) {
    for (const size of o.sizes) {
      const l = wrap(text, size, o);
      if (l && l.length <= o.lines) {
        r = { size, lines: l };
        break;
      }
    }
    if (!r) {
      const size = o.sizes[o.sizes.length - 1];
      let s = text;
      let l: string[] | null = null;
      while (s.length > 1 && (!l || l.length > o.lines)) {
        s = s.slice(0, -1);
        l = wrap(`${s.trimEnd()}…`, size, o);
      }
      r = { size, lines: l ?? [s] };
    }
    cache.set(key, r);
  }
  return r;
}
