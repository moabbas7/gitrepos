/**
 * Post-build: drops `segmentData` from prerendered REPO pages in .open-next/cache, before
 * `opennextjs-cloudflare deploy` copies the cache into static assets.
 *
 * segmentData holds the client router's per-segment PREFETCH payloads (`_tree`, `_index`, the page
 * segment and `_full`, a byte-for-byte copy of `rsc`): about a third of every repo page file.
 * Nothing prefetches repo pages: every <Link> to one uses prefetch={false}, so a click is a plain
 * navigation request (RSC: 1) answered from `rsc`, and a hard load from `html`. Other pages keep
 * their segments (header links to them may prefetch).
 *
 *   npx tsx scripts/slim-cache.ts   (runs as part of `npm run cf:build`)
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CACHE = ".open-next/cache";

/** Pure (unit-tested): the slimmed entry, or null when there's nothing to drop. */
export function slimEntry(path: string, json: string): string | null {
  if (!/\/\$\/repo\/[^/]+\/[^/]+\.cache$/.test(path)) return null;
  const entry = JSON.parse(json) as { type?: string; rsc?: string; html?: string; segmentData?: unknown };
  // Only app pages that can still answer both navigations (rsc) and hard loads (html).
  if (entry.type !== "app" || !entry.segmentData || typeof entry.rsc !== "string" || typeof entry.html !== "string") return null;
  delete entry.segmentData;
  return JSON.stringify(entry);
}

function walk(dir: string, out: string[]) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".cache")) out.push(p);
  }
}

if (process.argv[1]?.includes("slim-cache")) {
  if (!existsSync(CACHE)) {
    console.log(`[slim-cache] no ${CACHE}; nothing to do`);
  } else {
    const files: string[] = [];
    walk(CACHE, files);
    let slimmed = 0;
    let saved = 0;
    for (const f of files) {
      const before = readFileSync(f, "utf8");
      const after = slimEntry(f, before);
      if (after === null) continue;
      writeFileSync(f, after);
      slimmed++;
      saved += Buffer.byteLength(before) - Buffer.byteLength(after);
    }
    console.log(`[slim-cache] dropped prefetch segments from ${slimmed} repo pages (${(saved / 1048576).toFixed(1)} MiB)`);
  }
}
