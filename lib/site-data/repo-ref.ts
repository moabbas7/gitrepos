/**
 * Repository references (`owner/name` or a github.com URL). Pure and dependency-free so it runs in
 * the browser (the /promote booking check) as well as in Node (moderation script, build).
 */

const REF = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:\.git)?(?:[/?#].*)?$/;

/** Parses `owner/name`, `https://github.com/owner/name(.git)(/…)`, keeping the original case. */
export function parseRepoRef(input: string): { owner: string; name: string } | null {
  const s = input.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/^github\.com\//i, "");
  const m = s.match(REF);
  if (!m) return null;
  const name = m[2].replace(/\.git$/i, "");
  if (!name || name === "." || name === "..") return null;
  return { owner: m[1], name };
}

/** Normalises `owner/name`, `https://github.com/owner/name(.git)(/…)` to lower-cased `owner/name`. */
export function normalizeRepoRef(input: string): string | null {
  const r = parseRepoRef(input);
  return r ? `${r.owner}/${r.name}`.toLowerCase() : null;
}

/**
 * 16 hex chars of SHA-256(lower-cased full name), via WebCrypto (browser and Node). Must equal
 * hiddenHash() in lib/site-data/hidden.ts: /hidden.json holds these hashes.
 */
export async function hashName(fullName: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fullName.toLowerCase()));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
