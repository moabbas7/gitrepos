/** Pure helpers for scripts/build-report.ts (unit-tested). */

export type Manifest = Record<string, { hash: string; bytes: number }>;

/** Replaces the build-id directory in prerender-cache paths so builds can be compared by path. */
export function normalizePath(p: string): string {
  return p.replace(/^cdn-cgi\/_next_cache\/[^/]+\//, "cdn-cgi/_next_cache/<build>/");
}

export function categorize(p: string): string {
  if (p.startsWith("cdn-cgi/_next_cache/")) return /\/\$\/repo\//.test(p) ? "repo pages" : "other pages";
  if (p.startsWith("og/repo/")) return "og: repo";
  if (p.startsWith("og/")) return "og: pages";
  if (p.startsWith("badge/")) return "badges";
  if (p.startsWith("lists/")) return "lists";
  if (p.startsWith("data/")) return "data export";
  if (p.startsWith("sitemap")) return "sitemaps";
  if (p.startsWith("_next/")) return "_next (js/css)";
  return "other";
}

export interface BuildSummary {
  files: number;
  bytes: number;
  repos: number;
  filesPerRepo: number;
  bytesPerRepo: number;
  repoPageBytes: number;
  repoOgBytes: number;
  byCategory: Record<string, { files: number; bytes: number }>;
}

export function summarize(m: Manifest): BuildSummary {
  const byCategory: BuildSummary["byCategory"] = {};
  let files = 0;
  let bytes = 0;
  for (const [p, f] of Object.entries(m)) {
    const c = categorize(p);
    const e = (byCategory[c] ??= { files: 0, bytes: 0 });
    e.files++;
    e.bytes += f.bytes;
    files++;
    bytes += f.bytes;
  }
  const page = byCategory["repo pages"] ?? { files: 0, bytes: 0 };
  const og = byCategory["og: repo"] ?? { files: 0, bytes: 0 };
  const badges = byCategory["badges"] ?? { files: 0, bytes: 0 };
  const repos = page.files;
  const perRepoFiles = page.files + og.files + Math.max(0, badges.files - 1); // minus badge/featured.svg
  return {
    files,
    bytes,
    repos,
    filesPerRepo: repos ? perRepoFiles / repos : 0,
    bytesPerRepo: repos ? (page.bytes + og.bytes) / repos : 0,
    repoPageBytes: repos ? page.bytes / repos : 0,
    repoOgBytes: og.files ? og.bytes / og.files : 0,
    byCategory,
  };
}

export interface ManifestDiff {
  addedPaths: number;
  removedPaths: number;
  changedPaths: number;
  unchangedPaths: number;
  uploadFiles: number;
  uploadBytes: number;
  changedByCategory: Record<string, number>;
}

export function diffManifests(prev: Manifest, next: Manifest): ManifestDiff {
  const norm = (m: Manifest) => new Map(Object.entries(m).map(([p, f]) => [normalizePath(p), f]));
  const a = norm(prev);
  const b = norm(next);
  const prevHashes = new Set([...a.values()].map((f) => f.hash));
  const d: ManifestDiff = {
    addedPaths: 0,
    removedPaths: 0,
    changedPaths: 0,
    unchangedPaths: 0,
    uploadFiles: 0,
    uploadBytes: 0,
    changedByCategory: {},
  };
  const uploaded = new Set<string>();
  for (const [p, f] of b) {
    const old = a.get(p);
    if (!old) d.addedPaths++;
    else if (old.hash !== f.hash) d.changedPaths++;
    else d.unchangedPaths++;
    if (!old || old.hash !== f.hash) {
      const c = categorize(p);
      d.changedByCategory[c] = (d.changedByCategory[c] ?? 0) + 1;
    }
    if (!prevHashes.has(f.hash) && !uploaded.has(f.hash)) {
      uploaded.add(f.hash);
      d.uploadFiles++;
      d.uploadBytes += f.bytes;
    }
  }
  for (const p of a.keys()) if (!b.has(p)) d.removedPaths++;
  return d;
}

/** Added or changed paths (normalised), for the determinism check. */
export function changedPaths(prev: Manifest, next: Manifest): string[] {
  const a = new Map(Object.entries(prev).map(([p, f]) => [normalizePath(p), f.hash]));
  return Object.entries(next)
    .map(([p, f]) => [normalizePath(p), f.hash] as const)
    .filter(([p, h]) => a.get(p) !== h)
    .map(([p]) => p);
}
