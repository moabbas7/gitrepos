/**
 * /latest: the carousels we've posted (or are about to post) on Instagram, newest first. Built
 * from social_posts by build-snapshot (pure; unit-tested). A post appears as soon as it is
 * generated (about 3 h before its slot), so it is on the site before it goes out.
 *
 * Only our own copy is shown: the post title (caption hook), the one-line summary from its slide
 * (or the repo's stored summary/description), and links. Hidden repos (spam/blocklist) are dropped.
 *
 * Reels (reels_journal, live mode) appear once scheduled in Buffer, with their one repo, so the
 * LINK comment-to-DM flow that points here covers them too. Once the reel's YouTube Short is public
 * (channel_posts), it links to it.
 *
 * Launch posts (launch_posts, live mode) appear the same way, with the link to the announcement and
 * any related repos. Dry-run ones never do.
 *
 * The weekly long-form video (longform_videos, live mode) appears once it is confirmed public, with
 * its YouTube link and repos.
 */
import { isHidden, type HiddenSet } from "./hidden";

export const LATEST_DAYS = 14;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
/** Statuses that are on Instagram or queued to be. Skipped/failed/missed posts never went out. */
export const LATEST_STATUSES = ["generated", "pushed", "published"] as const;
/** Cover thumbnails emitted by scripts/emit-static.tsx: public/latest/<id>.webp. */
export const LATEST_THUMB = { width: 192, height: 240 } as const;
export const latestThumbPath = (id: string) => `/latest/${id}.webp`;

export interface LatestRepo {
  id: number;
  owner: string;
  name: string;
  line: string | null;
  /** Has a page on this site in this build. */
  onSite: boolean;
}

export interface LatestPost {
  id: string;
  kind: "daily" | "weekly" | "reel" | "launch" | "video";
  slotAt: string;
  title: string;
  /** Cover slide (remote PNG); the page prefers the local thumbnail when the build made one. */
  coverUrl: string | null;
  repos: LatestRepo[];
  /** Launch posts: the announcement. Videos and reels with a public Short: YouTube. */
  source?: { url: string; label: string };
}

/** A live launch post (SCHEDULED or PUBLISHED). */
export interface LatestSourceLaunch {
  id: string;
  slotAt: string;
  title: string;
  sourceUrl: string;
  sourceLabel: string;
  coverUrl: string | null;
  repos: { id: number; fullName: string }[];
}

export interface LatestSourcePost {
  id: string;
  kind: "daily" | "weekly";
  slotAt: string;
  status: string;
  repos: { id: number; fullName: string }[];
  slideUrls: string[];
  meta: Record<string, unknown>;
}

/** A live reel from reels_journal (SCHEDULED or PUBLISHED). */
export interface LatestSourceReel {
  folder: string;
  slotAt: string;
  repoUrl: string;
  title: string | null;
  thumbnailUrl: string | null;
  /** The reel's YouTube Short, once public. */
  youtubeId?: string | null;
}

/** Reel ids are slug-safe (the thumbnail step only takes [a-z0-9-] ids). */
export const reelLatestId = (folder: string) => `reel-${folder.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

/** A long-form video that is public (lib/longform/store.ts). */
export interface LatestSourceVideo {
  id: string;
  slotAt: string;
  title: string;
  youtubeId: string;
  repos: { id: number; fullName: string }[];
}

/** "https://github.com/owner/name" -> [owner, name], or null. */
export function repoFromUrl(url: string): [string, string] | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)\/?$/.exec(url.trim());
  return m ? [m[1], m[2]] : null;
}

export interface LatestRepoInfo {
  summary: string | null;
  description: string | null;
}

const oneLine = (s: string | null | undefined) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t || null;
};

/** The slide's one-liner, from the stored alt text "#<n> owner/name: <line>". */
function slideLine(meta: Record<string, unknown>, index: number, fullName: string): string | null {
  const alts = Array.isArray(meta.altTexts) ? meta.altTexts : [];
  const alt = alts[index + 1];
  const prefix = `#${index + 1} ${fullName}: `;
  return typeof alt === "string" && alt.startsWith(prefix) ? oneLine(alt.slice(prefix.length)) : null;
}

function postTitle(p: LatestSourcePost): string {
  const t = oneLine(typeof p.meta.title === "string" ? p.meta.title : null);
  if (t) return t;
  const h = oneLine(typeof p.meta.headline === "string" ? p.meta.headline.replace(/\[\[|\]\]/g, "") : null);
  if (h) return h;
  return p.kind === "weekly" ? "This week's top repos" : "Trending on GitHub";
}

export function buildLatest(
  posts: readonly LatestSourcePost[],
  opts: {
    now: Date;
    hidden: HiddenSet;
    info: ReadonlyMap<number, LatestRepoInfo>;
    onSite: (owner: string, name: string) => boolean;
    launches?: readonly LatestSourceLaunch[];
    reels?: readonly LatestSourceReel[];
    videos?: readonly LatestSourceVideo[];
    /** Repo id + stored text by "owner/name" (lowercase), for reels. */
    reelRepos?: ReadonlyMap<string, LatestRepoInfo & { id: number }>;
  },
): LatestPost[] {
  const from = opts.now.getTime() - LATEST_DAYS * 86_400_000;
  const out: LatestPost[] = [];
  const visible = (rs: readonly { id: number; fullName: string }[], line: (i: number, fullName: string) => string | null): LatestRepo[] => {
    const repos: LatestRepo[] = [];
    rs.forEach((r, i) => {
      const [owner, name] = r.fullName.split("/");
      if (!owner || !name || isHidden(opts.hidden, { id: r.id, owner, name })) return;
      const info = opts.info.get(r.id);
      repos.push({ id: r.id, owner, name, line: line(i, r.fullName) ?? oneLine(info?.summary) ?? oneLine(info?.description), onSite: opts.onSite(owner, name) });
    });
    return repos;
  };
  for (const p of posts) {
    if (!(LATEST_STATUSES as readonly string[]).includes(p.status)) continue;
    if (Date.parse(p.slotAt) < from || !p.slideUrls.length) continue;
    const repos = visible(p.repos, (i, fullName) => slideLine(p.meta, i, fullName));
    if (!repos.length) continue;
    out.push({ id: p.id, kind: p.kind, slotAt: p.slotAt, title: postTitle(p), coverUrl: p.slideUrls[0] ?? null, repos });
  }
  for (const l of opts.launches ?? []) {
    if (Date.parse(l.slotAt) < from || !/^https:\/\//.test(l.sourceUrl)) continue;
    out.push({ id: l.id, kind: "launch", slotAt: l.slotAt, title: l.title, coverUrl: l.coverUrl, repos: visible(l.repos, () => null), source: { url: l.sourceUrl, label: l.sourceLabel } });
  }
  for (const v of opts.videos ?? []) {
    if (Date.parse(v.slotAt) < from || !YOUTUBE_ID.test(v.youtubeId)) continue;
    out.push({
      id: v.id,
      kind: "video",
      slotAt: v.slotAt,
      title: v.title,
      coverUrl: `https://i.ytimg.com/vi/${v.youtubeId}/mqdefault.jpg`,
      repos: visible(v.repos, () => null),
      source: { url: `https://www.youtube.com/watch?v=${v.youtubeId}`, label: "YouTube" },
    });
  }
  for (const r of opts.reels ?? []) {
    if (Date.parse(r.slotAt) < from) continue;
    const parsed = repoFromUrl(r.repoUrl);
    if (!parsed) continue;
    const [owner, name] = parsed;
    const info = opts.reelRepos?.get(`${owner}/${name}`.toLowerCase());
    const id = info?.id ?? 0;
    if (isHidden(opts.hidden, { id, owner, name })) continue;
    out.push({
      id: reelLatestId(r.folder),
      kind: "reel",
      slotAt: r.slotAt,
      title: oneLine(r.title) ?? "Reel",
      coverUrl: r.thumbnailUrl,
      repos: [{ id, owner, name, line: oneLine(info?.summary) ?? oneLine(info?.description), onSite: opts.onSite(owner, name) }],
      ...(r.youtubeId && YOUTUBE_ID.test(r.youtubeId) ? { source: { url: `https://www.youtube.com/shorts/${r.youtubeId}`, label: "YouTube" } } : {}),
    });
  }
  return out.sort((a, b) => b.slotAt.localeCompare(a.slotAt));
}

/** "Sun 13 Dec, 20:27" in UK time (the posting schedule's clock). */
export function latestWhen(iso: string): string {
  const d = new Date(iso);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
}
