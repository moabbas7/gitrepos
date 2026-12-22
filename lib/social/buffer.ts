/**
 * Buffer GraphQL API client (https://api.buffer.com, personal API key as a Bearer token).
 * Free plan: 10 scheduled posts per channel, 150 requests / 15 min, 600 / 24 h.
 *
 * Media is uploaded to Buffer's media service first (`upload`, tus single request) and attached by
 * asset id (`assets: [{ image: { id } }]`). Buffer dropped `ImageAssetInput.url` in Dec 2026.
 *
 * Every created post is read back (`verifyPost`): it must be scheduled for automatic publishing at
 * the slot time with every slide attached, or it is deleted again and the push fails loudly.
 *
 * The schema is introspected once per run (`schemaCheck`): the payload only uses fields the live
 * schema declares, and a missing field fails the post cleanly (logged) instead of guessing.
 */

export const BUFFER_URL = "https://api.buffer.com";
export const UPLOAD_URL = "https://uploads.buffer.com/uploads";

export interface Channel {
  id: string;
  name: string;
  service: string;
  type?: string | null;
  displayName?: string | null;
  isQueuePaused?: boolean | null;
  isDisconnected?: boolean | null;
  organizationId?: string;
}

export interface Asset {
  id: string;
  status: string;
  thumbnail: string | null;
}

/** A post as Buffer reports it (read back after creating it, and after its slot). */
export interface BufferPost {
  id: string;
  text: string | null;
  dueAt: string | null;
  status: string | null;
  schedulingType: string | null;
  assetIds: (string | null)[];
  externalLink?: string | null;
  /** Buffer's publishing error, when status is "error". */
  error?: string | null;
}

export const POST_FIELDS = "id text dueAt status schedulingType externalLink error { message } assets { id }";
export type RawPost = {
  id: string;
  text?: string | null;
  dueAt?: string | null;
  status?: string | null;
  schedulingType?: string | null;
  externalLink?: string | null;
  error?: { message?: string | null } | null;
  assets?: { id?: string | null }[] | null;
};
export const toPost = (p: RawPost): BufferPost => ({
  id: p.id,
  text: p.text ?? null,
  dueAt: p.dueAt ?? null,
  status: p.status ?? null,
  schedulingType: p.schedulingType ?? null,
  assetIds: (p.assets ?? []).map((a) => a?.id ?? null),
  externalLink: p.externalLink ?? null,
  error: p.error?.message ?? null,
});

/**
 * Why a created post isn't what we asked for, or null. Scheduled: status scheduled, automatic
 * publishing, dueAt at the slot. Draft: status draft, automatic publishing. Both: every asset.
 */
export function verifyPost(p: BufferPost, want: { dueAt: Date | null; assets: number }): string | null {
  const seen = `status=${p.status} schedulingType=${p.schedulingType} dueAt=${p.dueAt} assets=${p.assetIds.length}`;
  const problems: string[] = [];
  if (want.dueAt) {
    if (p.status !== "scheduled") problems.push("not scheduled");
    if (!p.dueAt || Date.parse(p.dueAt) !== want.dueAt.getTime()) problems.push(`dueAt is not ${want.dueAt.toISOString()}`);
  } else if (p.status !== "draft") problems.push("not a draft");
  if (p.schedulingType !== "automatic") problems.push("not automatic publishing (Buffer would only send a reminder)");
  if (p.assetIds.length !== want.assets) problems.push(`${p.assetIds.length} of ${want.assets} images attached`);
  return problems.length ? `Buffer post ${p.id} is not as asked: ${problems.join(", ")} (${seen})` : null;
}

export class BufferError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface BufferOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface InputField {
  name: string;
  required: boolean;
}

export interface SchemaInfo {
  createPost: InputField[];
  image: InputField[];
  instagram: InputField[] | null;
  tiktok: InputField[] | null;
  /** Problems that make pushing impossible (shown in the dry run). */
  problems: string[];
}

export class BufferClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  requests = 0;
  private schema: SchemaInfo | null = null;

  constructor(private readonly opts: BufferOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      this.requests++;
      const res = await this.fetchImpl(BUFFER_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json", "User-Agent": "gitrepos-social" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 429 && attempt < 2) {
        const wait = Math.min(120, Number(res.headers.get("retry-after")) || 30);
        await this.sleep(wait * 1000);
        continue;
      }
      const text = await res.text();
      if (res.status === 401 || res.status === 403) throw new BufferError(`Buffer rejected the API key (HTTP ${res.status})`, res.status);
      if (!res.ok) throw new BufferError(`Buffer HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
      let json: { data?: T; errors?: { message: string }[] };
      try {
        json = JSON.parse(text);
      } catch {
        throw new BufferError(`Buffer returned non-JSON (HTTP ${res.status})`);
      }
      if (json.errors?.length) throw new BufferError(`Buffer GraphQL: ${json.errors.map((e) => e.message).join("; ").slice(0, 400)}`);
      if (!json.data) throw new BufferError("Buffer returned no data");
      return json.data;
    }
    throw new BufferError("Buffer rate limit: too many retries", 429);
  }

  async channels(): Promise<Channel[]> {
    const acc = await this.gql<{ account: { organizations: { id: string; name: string }[] } }>("query { account { organizations { id name } } }");
    const out: Channel[] = [];
    for (const org of acc.account.organizations) {
      const r = await this.gql<{ channels: Channel[] }>(
        "query($input: ChannelsInput!) { channels(input: $input) { id name service type displayName isQueuePaused isDisconnected } }",
        { input: { organizationId: org.id } },
      );
      out.push(...r.channels.map((c) => ({ ...c, organizationId: org.id })));
    }
    return out;
  }

  /** Single-request tus upload of media bytes (images and video, ≤100 MB). */
  async upload(organizationId: string, bytes: Buffer, filename: string): Promise<Asset> {
    const meta = [`filename ${Buffer.from(filename).toString("base64")}`, `organizationId ${Buffer.from(organizationId).toString("base64")}`].join(",");
    this.requests++;
    const res = await this.fetchImpl(UPLOAD_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.opts.apiKey}`,
        "Tus-Resumable": "1.0.0",
        "Content-Type": "application/offset+octet-stream",
        "Upload-Length": String(bytes.length),
        "Upload-Metadata": meta,
        "User-Agent": "gitrepos-social",
      },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(300_000),
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new BufferError(`Buffer rejected the API key (upload HTTP ${res.status})`, res.status);
    if (res.status !== 201 && res.status !== 200) throw new BufferError(`Buffer upload HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
    let j: { id?: string; status?: string; thumbnail?: string | null };
    try {
      j = JSON.parse(text);
    } catch {
      throw new BufferError(`Buffer upload returned non-JSON (HTTP ${res.status})`);
    }
    if (!j.id) throw new BufferError("Buffer upload returned no asset id");
    return { id: j.id, status: j.status ?? "processing", thumbnail: j.thumbnail ?? null };
  }

  /** Polls until the asset is ready (5 s, doubling, capped at 60 s; about 8 minutes in all). */
  async waitReady(organizationId: string, asset: Asset, maxWaitMs = 480_000): Promise<Asset> {
    let a = asset;
    let wait = 5_000;
    let waited = 0;
    while (a.status !== "ready") {
      if (a.status === "failed") throw new BufferError(`Buffer could not process the media (asset ${a.id} failed)`);
      if (waited >= maxWaitMs) throw new BufferError(`Buffer asset ${a.id} still ${a.status} after ${Math.round(waited / 1000)} s`);
      await this.sleep(wait);
      waited += wait;
      wait = Math.min(wait * 2, 60_000);
      const r = await this.gql<{ assets: { edges: { node: { id: string; status: string; thumbnail?: string | null } }[] } }>(
        "query($input: AssetsInput!) { assets(input: $input) { edges { node { id status thumbnail } } } }",
        { input: { organizationId, ids: [a.id] } },
      );
      const n = r.assets.edges.find((e) => e.node.id === a.id)?.node;
      if (n) a = { id: n.id, status: n.status, thumbnail: n.thumbnail ?? a.thumbnail };
    }
    return a;
  }

  /** Uploads images in order and waits until each is ready; returns their asset ids. */
  async uploadImages(organizationId: string, images: readonly Buffer[], prefix: string): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, bytes] of images.entries()) {
      const a = await this.waitReady(organizationId, await this.upload(organizationId, bytes, `${prefix}-${String(i + 1).padStart(2, "0")}.png`));
      ids.push(a.id);
    }
    return ids;
  }

  async getPost(id: string): Promise<BufferPost> {
    const r = await this.gql<{ post: RawPost | null }>(`query($input: PostInput!) { post(input: $input) { ${POST_FIELDS} } }`, { input: { id } });
    if (!r.post) throw new BufferError(`Buffer post ${id} was not found`);
    return toPost(r.post);
  }

  /** Instagram post type as Buffer stored it ("post", "story", "reel"), or null. */
  async getPostType(id: string): Promise<string | null> {
    const r = await this.gql<{ post: { metadata?: { type?: string | null } | null } | null }>(
      "query($input: PostInput!) { post(input: $input) { id metadata { __typename ... on InstagramPostMetadata { type } } } }",
      { input: { id } },
    );
    return r.post?.metadata?.type ?? null;
  }

  /** Reads the input types we use (one request, cached). */
  async schemaCheck(): Promise<SchemaInfo> {
    if (this.schema) return this.schema;
    const T = (name: string) =>
      `${name.replace(/\W/g, "")}: __type(name: "${name}") { inputFields { name type { kind name ofType { kind name } } } }`;
    const r = await this.gql<Record<string, { inputFields: { name: string; type: { kind: string } }[] } | null>>(
      `query { ${T("CreatePostInput")} ${T("ImageAssetInput")} ${T("InstagramPostMetadataInput")} ${T("TikTokPostMetadataInput")} }`,
    );
    const fields = (t: { inputFields: { name: string; type: { kind: string } }[] } | null | undefined) =>
      t?.inputFields?.map((f) => ({ name: f.name, required: f.type.kind === "NON_NULL" })) ?? null;
    const createPost = fields(r.CreatePostInput) ?? [];
    const image = fields(r.ImageAssetInput) ?? [];
    const problems: string[] = [];
    for (const f of ["text", "channelId", "dueAt", "mode", "assets"]) if (!createPost.some((x) => x.name === f)) problems.push(`CreatePostInput has no "${f}"`);
    if (!image.some((x) => x.name === "id")) problems.push('ImageAssetInput has no "id"');
    this.schema = { createPost, image, instagram: fields(r.InstagramPostMetadataInput), tiktok: fields(r.TikTokPostMetadataInput), problems };
    return this.schema;
  }

  /** The createPost input for one channel (exported for tests and the dry run). */
  async buildInput(p: { channel: Pick<Channel, "id" | "service">; text: string; dueAt: Date | null; assetIds: string[]; title: string; altTexts: string[]; type?: "post" | "story" }) {
    const story = p.type === "story";
    const s = await this.schemaCheck();
    if (s.problems.length) throw new BufferError(`Buffer schema changed: ${s.problems.join("; ")}`);
    const has = (name: string) => s.createPost.some((f) => f.name === name);
    const input: Record<string, unknown> = {
      // A Story is the image and nothing else: no text field at all.
      ...(story ? {} : { text: p.text }),
      channelId: p.channel.id,
      // dueAt null: a draft (draft test), never in the publishing schedule.
      ...(p.dueAt ? { mode: "customScheduled", dueAt: p.dueAt.toISOString() } : { mode: "addToQueue", saveToDraft: true }),
      assets: p.assetIds.map((id, i) => ({
        image: !story && s.image.some((f) => f.name === "metadata") ? { id, metadata: { altText: p.altTexts[i] ?? "Carousel slide" } } : { id },
      })),
    };
    if (!p.dueAt && !has("saveToDraft")) throw new BufferError('Buffer schema has no CreatePostInput "saveToDraft"');
    if (has("schedulingType")) input.schedulingType = "automatic";
    if (has("needsApproval")) input.needsApproval = false;
    if (story && (p.channel.service !== "instagram" || !has("metadata"))) throw new BufferError("Buffer can't take an Instagram Story on this channel");
    if (has("metadata")) {
      if (p.channel.service === "instagram") {
        if (!s.instagram) throw new BufferError("Buffer schema has no InstagramPostMetadataInput");
        input.metadata = { instagram: story ? { type: "story", shouldShareToFeed: false } : { type: "post", shouldShareToFeed: true } };
      } else if (p.channel.service === "tiktok") {
        if (!s.tiktok) throw new BufferError("Buffer schema has no TikTokPostMetadataInput");
        input.metadata = { tiktok: { title: p.title.slice(0, 90) } };
      }
    }
    // Any other required field we don't know about: fail rather than guess.
    const unknownRequired = s.createPost.filter((f) => f.required && !(f.name in input));
    if (unknownRequired.length) throw new BufferError(`Buffer requires fields we don't set: ${unknownRequired.map((f) => f.name).join(", ")}`);
    return input;
  }

  async createPost(input: Record<string, unknown>): Promise<string> {
    const r = await this.gql<{ createPost: { __typename: string; post?: { id: string }; message?: string } }>(
      `mutation($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id dueAt } } ... on MutationError { message } } }`,
      { input },
    );
    const c = r.createPost;
    if (!c.post?.id) throw new BufferError(`Buffer createPost: ${c.message ?? c.__typename}`);
    return c.post.id;
  }

  async deletePost(id: string): Promise<void> {
    const r = await this.gql<{ deletePost: { __typename: string; id?: string; message?: string } }>(
      `mutation($input: DeletePostInput!) { deletePost(input: $input) { __typename ... on DeletePostSuccess { id } ... on MutationError { message } } }`,
      { input: { id } },
    );
    // Deleting a post that is already gone is fine (skip-post may run twice).
    if (r.deletePost.__typename !== "DeletePostSuccess" && !/not found/i.test(r.deletePost.message ?? "")) {
      throw new BufferError(`Buffer deletePost: ${r.deletePost.message ?? r.deletePost.__typename}`);
    }
  }
}

/**
 * A carousel to create: images as bytes (uploaded once per Buffer organization). dueAt null = draft.
 * A function is called once, after the images are uploaded and before the first createPost (post-now
 * sets "10 minutes from now" then, however long the uploads took).
 */
export interface CarouselPost {
  text: string;
  dueAt: Date | null | (() => Date);
  images: Buffer[];
  title: string;
  altTexts: string[];
  /** Upload filename prefix (the post id). */
  name: string;
}

/**
 * Uploads the images, creates the post on every channel and reads each one back (verifyPost). If
 * any channel fails or isn't as asked, deletes the ones already created so nothing half-pushed or
 * wrongly scheduled stays in Buffer. Returns { channelId: bufferPostId }.
 */
export async function pushToChannels(client: BufferClient, channels: readonly Pick<Channel, "id" | "service">[], post: CarouselPost): Promise<Record<string, string>> {
  const created: Record<string, string> = {};
  let dueAt: Date | null | undefined = typeof post.dueAt === "function" ? undefined : post.dueAt;
  try {
    const known = await client.channels();
    const assetsByOrg = new Map<string, string[]>();
    for (const ch of channels) {
      const org = known.find((c) => c.id === ch.id)?.organizationId;
      if (!org) throw new BufferError(`Buffer channel ${ch.id} was not found in any organization`);
      if (!assetsByOrg.has(org)) assetsByOrg.set(org, await client.uploadImages(org, post.images, post.name));
      const assetIds = assetsByOrg.get(org)!;
      if (dueAt === undefined) dueAt = (post.dueAt as () => Date)();
      const input = await client.buildInput({ channel: ch, text: post.text, dueAt, assetIds, title: post.title, altTexts: post.altTexts });
      created[ch.id] = await client.createPost(input);
      const problem = verifyPost(await client.getPost(created[ch.id]), { dueAt, assets: assetIds.length });
      if (problem) throw new BufferError(problem);
    }
    return created;
  } catch (e) {
    for (const id of Object.values(created)) await client.deletePost(id).catch(() => {});
    throw e;
  }
}

/** What a pushed post's Buffer state means once its slot has passed. */
export type Outcome = { kind: "sent"; link: string | null } | { kind: "error"; message: string } | { kind: "pending"; status: string | null };

export function postOutcome(p: BufferPost): Outcome {
  if (p.status === "sent") return { kind: "sent", link: p.externalLink ?? null };
  if (p.status === "error") return { kind: "error", message: p.error ?? "Buffer reports a publishing error (no message)" };
  return { kind: "pending", status: p.status };
}
