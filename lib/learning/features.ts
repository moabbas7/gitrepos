/** What each sent post was: read from the posting tables (never written here). */
import type { Db } from "@/lib/db/types";
import { inClauseChunks, placeholders } from "@/lib/db/limits";
import { haystack, hasWord } from "@/lib/content-filter";
import { captionTitle } from "@/lib/reels/rows";
import { ukParts } from "@/lib/social/schedule";
import { THEMES, TRENDING, type Theme } from "@/lib/social/themes";
import { hookStyle } from "./hooks";
import type { Features, LearnPost, Platform, PostType } from "./types";
import type { BufferMetrics } from "./metrics";

const DAY = 86_400_000;
const parse = <T,>(s: string | null | undefined, fallback: T): T => {
  try {
    return s ? ((JSON.parse(s) as T) ?? fallback) : fallback;
  } catch {
    return fallback;
  }
};
const pad = (n: number) => String(n).padStart(2, "0");
const ukTime = (iso: string) => {
  const p = ukParts(new Date(iso));
  return `${pad(p.hour)}:${pad(p.minute)}`;
};

interface RepoInfo {
  id: number;
  full_name: string;
  language: string | null;
  topics: string;
}

/** The theme a caption is about, by the themes' own words and topics; null when none fits. */
export function captionTopic(text: string, repo: { fullName: string | null; topics: readonly string[] }, themes: readonly Theme[] = THEMES): string | null {
  const hay = haystack({ description: text.replace(/#\w+/g, " ") });
  const topics = repo.topics.map((t) => t.toLowerCase());
  let best: { id: string; n: number } | null = null;
  for (const t of themes) {
    if (t.id === TRENDING) continue;
    const n = t.only
      ? repo.fullName && t.only.has(repo.fullName.toLowerCase()) ? 5 : 0
      : 2 * t.phrases.filter((p) => hasWord(hay, p)).length + t.topics.filter((x) => topics.includes(x)).length;
    if (n > 0 && (!best || n > best.n)) best = { id: t.id, n };
  }
  return best?.id ?? null;
}

export interface SentPost {
  bufferId: string;
  postId: string;
  platform: Platform;
  type: PostType;
  slotAt: string;
  features: Features;
}

const TYPE: Record<string, PostType> = { daily: "carousel", weekly: "recap", launch: "launch", reel: "reel" };

/** Every post we sent in the last `days` days, on every platform. `igChannel`: Buffer channel id. */
export async function sentPosts(db: Db, now: Date, igChannel: string, days = 90): Promise<SentPost[]> {
  const from = new Date(now.getTime() - days * DAY).toISOString();
  const to = now.toISOString();
  const [social, launches, stories, reels, channels] = [
    await db.all<{ id: string; kind: string; slot_at: string; status: string; repos: string; caption: string | null; slide_urls: string; buffer_ids: string; meta: string | null }>(
      "SELECT id, kind, slot_at, status, repos, caption, slide_urls, buffer_ids, meta FROM social_posts WHERE slot_at >= ? AND slot_at <= ?",
      [from, to],
    ),
    await db.all<{ id: string; slot_at: string; status: string; title: string; caption: string | null; repos: string; slide_urls: string; buffer_post_id: string | null }>(
      "SELECT id, slot_at, status, title, caption, repos, slide_urls, buffer_post_id FROM launch_posts WHERE mode = 'live' AND slot_at >= ? AND slot_at <= ?",
      [from, to],
    ),
    await db.all<{ id: string; slot_at: string; buffer_post_id: string }>(
      "SELECT id, slot_at, buffer_post_id FROM promo_stories WHERE mode = 'live' AND status IN ('SCHEDULED', 'PUBLISHED') AND buffer_post_id IS NOT NULL AND slot_at >= ? AND slot_at <= ?",
      [from, to],
    ),
    await db.all<{ folder: string; date_uk: string; slot_at: string; status: string; title: string | null; repo_url: string | null; buffer_post_id: string | null }>(
      "SELECT folder, date_uk, slot_at, status, title, repo_url, buffer_post_id FROM reels_journal WHERE mode = 'live' AND slot_at IS NOT NULL AND slot_at >= ? AND slot_at <= ?",
      [from, to],
    ),
    await db.all<{ post_id: string; channel: "tiktok" | "youtube"; kind: string; slot_at: string; title: string | null; caption: string | null; media: number; buffer_post_id: string }>(
      "SELECT post_id, channel, kind, slot_at, title, caption, media, buffer_post_id FROM channel_posts WHERE mode = 'live' AND status IN ('SCHEDULED', 'PUBLISHED') AND buffer_post_id IS NOT NULL AND slot_at >= ? AND slot_at <= ?",
      [from, to],
    ),
  ];

  // Topics and languages of the repos shown.
  type Ref = { id: number; fullName: string };
  const refs = [...social, ...launches].flatMap((p) => parse<Ref[]>(p.repos, []));
  const reelRepo = (url: string | null) => /github\.com\/([^/]+\/[^/?#]+)/.exec(url ?? "")?.[1].toLowerCase() ?? null;
  const byId = new Map<number, RepoInfo>();
  const byName = new Map<string, RepoInfo>();
  const keep = (rows: RepoInfo[]) => rows.forEach((r) => (byId.set(r.id, r), byName.set(r.full_name, r)));
  const SQL = "SELECT id, full_name, language, topics FROM repos WHERE";
  for (const c of inClauseChunks([...new Set(refs.map((r) => r.id))])) keep(await db.all<RepoInfo>(`${SQL} id IN (${placeholders(c)})`, c));
  for (const c of inClauseChunks([...new Set(reels.map((r) => reelRepo(r.repo_url)).filter((x): x is string => !!x))])) keep(await db.all<RepoInfo>(`${SQL} full_name IN (${placeholders(c)})`, c));
  const info = (rs: (RepoInfo | undefined)[]) => {
    const ok = rs.filter((r): r is RepoInfo => !!r);
    return { topics: [...new Set(ok.flatMap((r) => parse<string[]>(r.topics, [])))].slice(0, 25), languages: [...new Set(ok.map((r) => r.language).filter((l): l is string => !!l))] };
  };

  const base = new Map<string, Features>();
  const out: SentPost[] = [];
  const add = (bufferId: string | null | undefined, postId: string, platform: Platform, type: PostType, slotAt: string, features: Features) => {
    if (bufferId) out.push({ bufferId, postId, platform, type, slotAt, features });
  };
  for (const p of social) {
    const meta = parse<{ theme?: string; headline?: string; title?: string }>(p.meta, {});
    const repos = parse<Ref[]>(p.repos, []);
    const headline = (meta.headline ?? meta.title ?? "").replace(/\[\[|\]\]/g, "");
    const f: Features = {
      // Dailies from before themes existed were all Trending Today.
      theme: p.kind === "daily" ? (meta.theme ?? TRENDING) : null,
      hookStyle: headline ? hookStyle(headline) : null,
      title: headline || null,
      repos: repos.map((r) => r.fullName),
      ...info(repos.map((r) => byId.get(r.id))),
      time: ukTime(p.slot_at),
      captionLength: (p.caption ?? "").length,
      slides: parse<string[]>(p.slide_urls, []).length,
    };
    base.set(p.id, f);
    if (["pushed", "published"].includes(p.status)) add(parse<Record<string, string>>(p.buffer_ids, {})[igChannel], p.id, "instagram", TYPE[p.kind], p.slot_at, f);
  }
  for (const p of launches) {
    const repos = parse<Ref[]>(p.repos, []);
    const i = info(repos.map((r) => byId.get(r.id)));
    const f: Features = { theme: captionTopic(p.caption ?? p.title, { fullName: null, topics: [] }), hookStyle: hookStyle(p.title), title: p.title, repos: repos.map((r) => r.fullName), ...i, time: ukTime(p.slot_at), captionLength: (p.caption ?? "").length, slides: parse<string[]>(p.slide_urls, []).length };
    base.set(p.id, f);
    if (["SCHEDULED", "PUBLISHED"].includes(p.status)) add(p.buffer_post_id, p.id, "instagram", "launch", p.slot_at, f);
  }
  for (const p of stories) add(p.buffer_post_id, p.id, "instagram", "story", p.slot_at, { theme: null, hookStyle: null, title: null, repos: [], topics: [], languages: [], time: ukTime(p.slot_at), captionLength: 0, slides: 1 });
  for (const p of reels) {
    const name = reelRepo(p.repo_url);
    const i = info([name ? byName.get(name) : undefined]);
    const f: Features = { theme: captionTopic(p.title ?? "", { fullName: name, topics: i.topics }), hookStyle: p.title ? hookStyle(p.title) : null, title: p.title, repos: name ? [name] : [], ...i, time: ukTime(p.slot_at), captionLength: 0, slides: 0, folder: p.folder, dateUk: p.date_uk };
    base.set(p.folder, f);
    if (["SCHEDULED", "PUBLISHED"].includes(p.status)) add(p.buffer_post_id, p.folder, "instagram", "reel", p.slot_at, f);
  }
  for (const p of channels) {
    const b = base.get(p.post_id);
    const f: Features = b ?? { theme: null, hookStyle: p.title ? hookStyle(p.title) : null, title: p.title, repos: [], topics: [], languages: [], time: ukTime(p.slot_at), captionLength: 0, slides: 0, ...(p.kind === "reel" ? { folder: p.post_id } : {}) };
    add(p.buffer_post_id, p.post_id, p.channel, TYPE[p.kind], p.slot_at, { ...f, captionLength: (p.caption ?? "").length, slides: p.kind === "reel" ? 0 : p.media });
  }
  return out;
}

/** A sent post plus what Buffer reported. Reels only have their full caption in Buffer. */
export function toLearnPost(s: SentPost, m: BufferMetrics | undefined, now: Date): LearnPost {
  const f = { ...s.features };
  if (s.type === "reel" && m?.text) {
    f.captionLength = m.text.length;
    f.title ??= captionTitle(m.text);
    f.theme = captionTopic(m.text, { fullName: f.repos[0] ?? null, topics: f.topics });
  }
  return { bufferId: s.bufferId, postId: s.postId, platform: s.platform, type: s.type, sentAt: m?.sentAt ?? s.slotAt, features: f, metrics: m?.metrics ?? null, metricsUpdatedAt: m?.metrics ? (m.updatedAt ?? now.toISOString()) : null, score: null };
}
