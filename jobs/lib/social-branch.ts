/**
 * Carousel slide images on the orphan `social` branch of this (public) repo, served by
 * raw.githubusercontent.com as plain image/png — free, no login, direct file links, which is what
 * Buffer needs. Buffer copies the media when a post is created, so a URL only has to work at
 * push time; we keep 14 days for reference. The branch is force-pushed as ONE commit (like the
 * data branch), so old images really disappear and the repo doesn't grow.
 *
 * Only the `social` workflow writes it (concurrency group `social`), so pushes never race.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forcePushSingleCommit, git } from "./data-store";

export const SOCIAL_BRANCH = process.env.SOCIAL_BRANCH || "social";
export const SOCIAL_DIR = process.env.SOCIAL_DIR || ".data/social-branch";
export const KEEP_DAYS = 14;

export function repoSlug(): string {
  return process.env.GITHUB_REPOSITORY || "moabbas7/gitrepos";
}

export function slideUrl(postId: string, index: number, repo = repoSlug(), branch = SOCIAL_BRANCH): string {
  return `https://raw.githubusercontent.com/${repo}/${branch}/posts/${postId}/${String(index + 1).padStart(2, "0")}.png`;
}

/** Attach the social branch as a worktree at SOCIAL_DIR (or start an empty orphan). */
export function checkoutSocialBranch(repoDir = process.cwd()) {
  if (existsSync(join(SOCIAL_DIR, ".git"))) return;
  rmSync(SOCIAL_DIR, { recursive: true, force: true });
  let hasRemote = true;
  try {
    git(repoDir, "fetch", "--depth=1", "origin", `+refs/heads/${SOCIAL_BRANCH}:refs/remotes/origin/${SOCIAL_BRANCH}`);
  } catch {
    hasRemote = false;
  }
  if (hasRemote) git(repoDir, "worktree", "add", "--force", "--detach", SOCIAL_DIR, `origin/${SOCIAL_BRANCH}`);
  else {
    git(repoDir, "worktree", "add", "--force", "--detach", SOCIAL_DIR);
    git(SOCIAL_DIR, "checkout", "--orphan", "social-init");
    git(SOCIAL_DIR, "rm", "-rf", "--quiet", "--ignore-unmatch", ".");
  }
}

/** Slot date in a post id (daily-2026-12-14-0621 / weekly-2026-12-18 / launch-2026-12-22-… / story-2026-12-22), or null. */
export function postIdDate(id: string): Date | null {
  const m = /^(?:daily|weekly|launch|story)-(\d{4}-\d{2}-\d{2})/.exec(id);
  return m ? new Date(`${m[1]}T00:00:00Z`) : null;
}

/** Post folders older than KEEP_DAYS (pure, tested). */
export function expiredPosts(ids: readonly string[], now: Date, keepDays = KEEP_DAYS): string[] {
  return ids.filter((id) => {
    const d = postIdDate(id);
    return d !== null && now.getTime() - d.getTime() > keepDays * 86_400_000;
  });
}

/** Writes one post's slides into the worktree and drops expired posts. Returns the public URLs. */
export function addPostImages(postId: string, pngs: readonly Buffer[], now: Date, dir = SOCIAL_DIR): string[] {
  const postsDir = join(dir, "posts");
  mkdirSync(postsDir, { recursive: true });
  for (const old of expiredPosts(readdirSync(postsDir), now)) rmSync(join(postsDir, old), { recursive: true, force: true });
  const out = join(postsDir, postId);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  pngs.forEach((p, i) => writeFileSync(join(out, `${String(i + 1).padStart(2, "0")}.png`), p));
  writeFileSync(
    join(dir, "README.md"),
    "# GitRepos carousel images\n\nMachine-written by the `social` workflow: slide images for scheduled @gitrepos.si posts, " +
      `kept ${KEEP_DAYS} days. Force-pushed as a single commit; do not edit.\n`,
  );
  return pngs.map((_, i) => slideUrl(postId, i));
}

export function publishSocialBranch(message: string, dir = SOCIAL_DIR) {
  forcePushSingleCommit(dir, SOCIAL_BRANCH, message);
}

/**
 * Waits until every URL serves an image (raw.githubusercontent.com can lag a few seconds after a
 * push). Never posts something Buffer can't fetch.
 */
export async function waitForUrls(urls: readonly string[], opts: { fetchImpl?: typeof fetch; tries?: number; delayMs?: number } = {}): Promise<string | null> {
  const f = opts.fetchImpl ?? fetch;
  const tries = opts.tries ?? 8;
  for (let t = 0; t < tries; t++) {
    const bad: string[] = [];
    for (const u of urls) {
      try {
        const res = await f(u, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(15_000) });
        const type = res.headers.get("content-type") ?? "";
        if (!res.ok || !type.startsWith("image/png")) bad.push(`${u} (HTTP ${res.status}, ${type || "no type"})`);
      } catch (e) {
        bad.push(`${u} (${(e as Error).message})`);
      }
    }
    if (!bad.length) return null;
    if (t === tries - 1) return `slide images not reachable: ${bad.slice(0, 2).join("; ")}`;
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 10_000));
  }
  return "unreachable";
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * The slide PNGs' bytes, in order, for uploading to Buffer (push may run hours after generate, so
 * the bytes come from the published URLs, which waitForUrls has already checked).
 */
export async function downloadSlides(urls: readonly string[], fetchImpl: typeof fetch = fetch): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for (const u of urls) {
    const res = await fetchImpl(u, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`slide ${u}: HTTP ${res.status}`);
    const b = Buffer.from(await res.arrayBuffer());
    if (!b.subarray(0, 4).equals(PNG_MAGIC)) throw new Error(`slide ${u} is not a PNG`);
    out.push(b);
  }
  return out;
}

/** Slides that Buffer can be given: every URL serves a PNG, then their bytes. */
export async function loadSlides(urls: readonly string[]): Promise<Buffer[]> {
  const problem = await waitForUrls(urls);
  if (problem) throw new Error(problem);
  return downloadSlides(urls);
}
