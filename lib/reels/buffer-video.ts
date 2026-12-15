/**
 * Buffer calls for reels: find the exact channel, upload the video bytes to Buffer's media service,
 * wait for the asset to be ready, create the post (draft or scheduled), read it back, and list a
 * channel's posts for reconciliation. Queries reuse BufferClient.gql (retries on 429); the create
 * call has its own request so its failure can be classified:
 *   - "rejected":  Buffer definitely did not create a post (HTTP 4xx, or a MutationError result)
 *   - "ambiguous": a post may or may not exist (timeout, network, 5xx, non-JSON, GraphQL errors);
 *                  the caller must never repeat the call, only reconcile.
 * Docs: developers.buffer.com (hosting-media, create-draft-post, posts-and-scheduling).
 */
import { BUFFER_URL, BufferClient } from "@/lib/social/buffer";

export const UPLOAD_URL = "https://uploads.buffer.com/uploads";

export interface ReelChannel {
  id: string;
  name: string;
  service: string;
  type: string | null;
  isDisconnected: boolean | null;
  isQueuePaused: boolean | null;
  organizationId: string;
}

export interface Asset {
  id: string;
  status: string;
  thumbnail: string | null;
}

export interface BufferPost {
  id: string;
  text: string | null;
  dueAt: string | null;
  status: string | null;
  schedulingType: string | null;
  assetIds: (string | null)[];
}

export type CreateResult = { kind: "created"; id: string } | { kind: "rejected"; message: string } | { kind: "ambiguous"; message: string };

export interface ReelPostInput {
  channelId: string;
  text: string;
  assetId: string;
  /** Live: the publish instant. Draft: omitted (saveToDraft). */
  dueAt?: Date;
}

/** The createPost input (exported for tests). */
export function reelPostInput(p: ReelPostInput): Record<string, unknown> {
  const base = {
    channelId: p.channelId,
    text: p.text,
    schedulingType: "automatic",
    metadata: { instagram: { type: "reel", shouldShareToFeed: true } },
    assets: [{ video: { id: p.assetId } }],
  };
  return p.dueAt ? { ...base, mode: "customScheduled", dueAt: p.dueAt.toISOString() } : { ...base, mode: "addToQueue", saveToDraft: true };
}

const POST_FIELDS = "id text dueAt status schedulingType assets { id }";
type RawPost = { id: string; text?: string | null; dueAt?: string | null; status?: string | null; schedulingType?: string | null; assets?: { id?: string | null }[] | null };
const toPost = (p: RawPost): BufferPost => ({
  id: p.id,
  text: p.text ?? null,
  dueAt: p.dueAt ?? null,
  status: p.status ?? null,
  schedulingType: p.schedulingType ?? null,
  assetIds: (p.assets ?? []).map((a) => a?.id ?? null),
});

export class ReelBuffer {
  readonly client: BufferClient;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: { apiKey: string; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.client = new BufferClient({ apiKey: opts.apiKey, fetchImpl: this.fetchImpl, sleep: this.sleep });
  }

  /** The channel with exactly this ID, in whichever organization has it; null if none. */
  async findChannel(channelId: string): Promise<ReelChannel | null> {
    const acc = await this.client.gql<{ account: { organizations: { id: string }[] } }>("query { account { organizations { id } } }");
    for (const org of acc.account.organizations) {
      const r = await this.client.gql<{ channels: Omit<ReelChannel, "organizationId">[] }>(
        "query($input: ChannelsInput!) { channels(input: $input) { id name service type isDisconnected isQueuePaused } }",
        { input: { organizationId: org.id } },
      );
      const ch = r.channels.find((c) => c.id === channelId);
      if (ch) return { ...ch, organizationId: org.id };
    }
    return null;
  }

  /** Single-request tus upload of the video bytes (≤100 MB). */
  async upload(organizationId: string, bytes: Buffer, filename: string): Promise<Asset> {
    const meta = [`filename ${Buffer.from(filename).toString("base64")}`, `organizationId ${Buffer.from(organizationId).toString("base64")}`].join(",");
    const res = await this.fetchImpl(UPLOAD_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.opts.apiKey}`,
        "Tus-Resumable": "1.0.0",
        "Content-Type": "application/offset+octet-stream",
        "Upload-Length": String(bytes.length),
        "Upload-Metadata": meta,
        "User-Agent": "gitrepos-reels",
      },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(300_000),
    });
    const text = await res.text();
    if (res.status !== 201 && res.status !== 200) throw new Error(`Buffer upload HTTP ${res.status}: ${text.slice(0, 200)}`);
    let j: { id?: string; status?: string; thumbnail?: string | null };
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error(`Buffer upload returned non-JSON (HTTP ${res.status})`);
    }
    if (!j.id) throw new Error("Buffer upload returned no asset id");
    return { id: j.id, status: j.status ?? "processing", thumbnail: j.thumbnail ?? null };
  }

  /** Polls until the asset is ready (5 s, doubling, capped at 60 s; about 8 minutes in all). */
  async waitReady(organizationId: string, asset: Asset, maxWaitMs = 480_000): Promise<Asset> {
    let a = asset;
    let wait = 5_000;
    let waited = 0;
    while (a.status !== "ready") {
      if (a.status === "failed") throw new Error(`Buffer could not process the video (asset ${a.id} failed)`);
      if (waited >= maxWaitMs) throw new Error(`Buffer asset ${a.id} still ${a.status} after ${Math.round(waited / 1000)} s`);
      await this.sleep(wait);
      waited += wait;
      wait = Math.min(wait * 2, 60_000);
      const r = await this.client.gql<{ assets: { edges: { node: { id: string; status: string; thumbnail?: string | null } }[] } }>(
        "query($input: AssetsInput!) { assets(input: $input) { edges { node { id status thumbnail } } } }",
        { input: { organizationId, ids: [a.id] } },
      );
      const n = r.assets.edges.find((e) => e.node.id === a.id)?.node;
      if (n) a = { id: n.id, status: n.status, thumbnail: n.thumbnail ?? a.thumbnail };
    }
    return a;
  }

  /** One create call, never retried here. */
  async createPost(input: Record<string, unknown>): Promise<CreateResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(BUFFER_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json", "User-Agent": "gitrepos-reels" },
        body: JSON.stringify({
          query: `mutation($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`,
          variables: { input },
        }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      return { kind: "ambiguous", message: `no response: ${(e as Error)?.message ?? e}` };
    }
    const text = await res.text().catch(() => "");
    // 4xx (except timeout/rate limit) is refused before anything is created.
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return { kind: "rejected", message: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    if (!res.ok) return { kind: "ambiguous", message: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    let j: { data?: { createPost?: { __typename?: string; post?: { id?: string }; message?: string } }; errors?: { message: string }[] };
    try {
      j = JSON.parse(text);
    } catch {
      return { kind: "ambiguous", message: "non-JSON reply" };
    }
    const c = j.data?.createPost;
    if (c?.post?.id) return { kind: "created", id: c.post.id };
    if (c && c.__typename && c.__typename !== "PostActionSuccess") return { kind: "rejected", message: `${c.__typename}: ${c.message ?? ""}`.trim() };
    return { kind: "ambiguous", message: j.errors?.length ? `GraphQL: ${j.errors.map((e) => e.message).join("; ").slice(0, 300)}` : "reply had no post id" };
  }

  async getPost(id: string): Promise<BufferPost> {
    const r = await this.client.gql<{ post: RawPost }>(`query($input: PostInput!) { post(input: $input) { ${POST_FIELDS} } }`, { input: { id } });
    return toPost(r.post);
  }

  /** A channel's posts matching the filter (up to 200). */
  async listPosts(organizationId: string, channelId: string, filter: { status: string[]; dueAt?: { start: string; end: string }; createdAt?: { start: string } }): Promise<BufferPost[]> {
    const out: BufferPost[] = [];
    let after: string | null = null;
    for (let page = 0; page < 4; page++) {
      const r: { posts: { edges: { node: RawPost }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.client.gql(
        `query($input: PostsInput!, $after: String) { posts(first: 50, after: $after, input: $input) { edges { node { ${POST_FIELDS} } } pageInfo { hasNextPage endCursor } } }`,
        { input: { organizationId, filter: { channelIds: [channelId], ...filter } }, after },
      );
      out.push(...r.posts.edges.map((e) => toPost(e.node)));
      if (!r.posts.pageInfo.hasNextPage || !r.posts.pageInfo.endCursor) break;
      after = r.posts.pageInfo.endCursor;
    }
    return out;
  }
}

export type ReelBufferLike = Pick<ReelBuffer, "findChannel" | "upload" | "waitReady" | "createPost" | "getPost" | "listPosts">;
