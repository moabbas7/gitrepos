/**
 * Size + churn report for a built site (.open-next/assets + the prerender cache that
 * `opennextjs-cloudflare deploy` copies into assets/cdn-cgi/_next_cache).
 *
 *   npx tsx scripts/build-report.ts                         # report
 *   npx tsx scripts/build-report.ts --out .data/build-manifest.json
 *   npx tsx scripts/build-report.ts --prev .data/build-manifest.prev.json [--max-changed=0 --ignore=status.json,…]
 *
 * Wrangler uploads static assets by content hash, so "would upload" counts the files whose
 * content hash is not in the previous build: that is the real per-deploy upload. Paths that
 * hold a build id are normalised so a stable build id shows up as unchanged paths.
 * Writes a Markdown summary to $GITHUB_STEP_SUMMARY when set. Never fails unless --max-changed
 * is given and exceeded.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { changedPaths, diffManifests, summarize, type Manifest } from "../lib/build-report";

const ASSETS = ".open-next/assets";
const CACHE = ".open-next/cache";

function walk(dir: string, base: string, out: Manifest, prefix = "") {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out, prefix);
    else {
      const buf = readFileSync(p);
      out[prefix + relative(base, p)] = { hash: createHash("sha256").update(buf).digest("hex").slice(0, 32), bytes: buf.length };
    }
  }
}

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ??
  (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined);

const manifest: Manifest = {};
walk(ASSETS, ASSETS, manifest);
// Not yet copied by deploy: count it where it will end up.
if (!existsSync(join(ASSETS, "cdn-cgi/_next_cache"))) walk(CACHE, CACHE, manifest, "cdn-cgi/_next_cache/");

const s = summarize(manifest);
const lines = [
  `### Build size`,
  ``,
  `| | Files | MiB |`,
  `|---|---:|---:|`,
  ...Object.entries(s.byCategory)
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(([k, v]) => `| ${k} | ${v.files} | ${(v.bytes / 1048576).toFixed(1)} |`),
  `| **total** | **${s.files}** | **${(s.bytes / 1048576).toFixed(1)}** |`,
  ``,
  `Repo pages: ${s.repos}, files per repo: ${s.filesPerRepo.toFixed(2)}, bytes per repo: ${(s.bytesPerRepo / 1024).toFixed(0)} KiB ` +
    `(page ${(s.repoPageBytes / 1024).toFixed(0)} KiB avg, OG ${(s.repoOgBytes / 1024).toFixed(0)} KiB avg)`,
];

const prevPath = arg("prev");
let changed = 0;
if (prevPath && existsSync(prevPath)) {
  const d = diffManifests(JSON.parse(readFileSync(prevPath, "utf8")) as Manifest, manifest);
  // --ignore: paths that change on every build by design (status.json, data/latest.*).
  const ignore = new Set((arg("ignore") ?? "").split(",").filter(Boolean));
  changed = changedPaths(JSON.parse(readFileSync(prevPath, "utf8")) as Manifest, manifest).filter((p) => !ignore.has(p)).length;
  lines.push(
    ``,
    `### Changes since the previous build`,
    ``,
    `- paths: ${d.addedPaths} added, ${d.removedPaths} removed, ${d.changedPaths} changed, ${d.unchangedPaths} unchanged`,
    `- would upload (new content hashes): **${d.uploadFiles} files, ${(d.uploadBytes / 1048576).toFixed(1)} MiB**`,
    `- changed by category: ${Object.entries(d.changedByCategory).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`,
  );
} else if (prevPath) lines.push(``, `(no previous manifest at ${prevPath})`);

const text = lines.join("\n");
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
const out = arg("out");
if (out) writeFileSync(out, JSON.stringify(manifest));
const json = arg("json");
if (json) writeFileSync(json, JSON.stringify({ ...s, changed }, null, 2));

const maxChanged = arg("max-changed");
if (maxChanged !== undefined && prevPath && changed > Number(maxChanged)) {
  console.error(`[build-report] ${changed} paths changed with identical data, more than --max-changed=${maxChanged}: the build is not deterministic`);
  process.exit(1);
}
