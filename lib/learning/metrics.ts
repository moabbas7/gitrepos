/**
 * Post metrics from Buffer (Post.metrics, developers.buffer.com/guides/post-metrics). Read-only.
 * Buffer refreshes them once a day, for 30 days after a post is sent (YouTube: 90). A failure on one
 * platform is returned as a problem, never thrown, and the other platforms are still read.
 */
import type { BufferClient } from "@/lib/social/buffer";
import { PLATFORMS, type MetricName, type Metrics, type Platform } from "./types";

const DAY = 86_400_000;
export const COLLECT_DAYS: Record<Platform, number> = { instagram: 30, tiktok: 30, youtube: 90 };

const NAMES: Record<string, MetricName> = {
  views: "views",
  reach: "reach",
  likes: "likes",
  reactions: "likes", // what Buffer calls Instagram likes
  comments: "comments",
  shares: "shares",
  saves: "saves",
  follows: "follows",
  averageTimeWatched: "avgWatch",
  totalTimeWatched: "totalWatch",
};
/** A sent post with any activity can't have none of these: 0 means the network left it out. */
const ZERO_IS_MISSING: readonly MetricName[] = ["views", "reach", "avgWatch", "totalWatch"];

export function parseMetrics(raw: unknown): Metrics | null {
  if (!Array.isArray(raw)) return null;
  const out: Metrics = {};
  let impressions: number | undefined;
  for (const m of raw as { type?: unknown; value?: unknown }[]) {
    if (typeof m?.type !== "string" || typeof m.value !== "number" || !Number.isFinite(m.value) || m.value < 0) continue;
    if (m.type === "impressions") impressions = m.value;
    const k = Object.hasOwn(NAMES, m.type) ? NAMES[m.type] : null;
    if (k) out[k] = m.value;
  }
  if (!out.views && impressions) out.views = impressions;
  if (Object.values(out).some((v) => v > 0)) for (const k of ZERO_IS_MISSING) if (out[k] === 0) delete out[k];
  return Object.keys(out).length ? out : null;
}

export interface BufferMetrics {
  sentAt: string | null;
  text: string;
  metrics: Metrics | null;
  updatedAt: string | null;
}

interface Node {
  id: string;
  text?: string | null;
  sentAt?: string | null;
  metrics?: unknown;
  metricsUpdatedAt?: string | null;
}
type Page = { posts: { edges: { node: Node }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };

const QUERY = `query($input: PostsInput!, $after: String) { posts(first: 50, after: $after, input: $input) {
  edges { node { id text sentAt metricsUpdatedAt metrics { type value } } } pageInfo { hasNextPage endCursor } } }`;
const MAX_PAGES = 10;

/** Every sent post in the window on these channels, by Buffer post id. */
export async function fetchMetrics(client: Pick<BufferClient, "gql" | "channels">, channels: Partial<Record<Platform, string>>, now: Date): Promise<{ posts: Map<string, BufferMetrics>; problems: string[] }> {
  const posts = new Map<string, BufferMetrics>();
  const problems: string[] = [];
  const known = await client.channels();
  for (const p of PLATFORMS) {
    const id = channels[p];
    if (!id) continue;
    try {
      const organizationId = known.find((c) => c.id === id)?.organizationId;
      if (!organizationId) throw new Error("the channel was not found in Buffer");
      const filter = { channelIds: [id], status: ["sent"], dueAt: { start: new Date(now.getTime() - COLLECT_DAYS[p] * DAY).toISOString(), end: now.toISOString() } };
      let after: string | null = null;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) {
          problems.push(`${p} metrics: more than ${MAX_PAGES * 50} posts, the rest was not read`);
          break;
        }
        const r: Page = await client.gql<Page>(QUERY, { input: { organizationId, filter }, after });
        for (const { node: n } of r.posts.edges) posts.set(n.id, { sentAt: n.sentAt ?? null, text: n.text ?? "", metrics: parseMetrics(n.metrics), updatedAt: n.metricsUpdatedAt ?? null });
        after = r.posts.pageInfo.endCursor;
        if (!r.posts.pageInfo.hasNextPage || !after) break;
      }
    } catch (e) {
      problems.push(`${p} metrics unavailable: ${(e as Error).message}`);
    }
  }
  return { posts, problems };
}
