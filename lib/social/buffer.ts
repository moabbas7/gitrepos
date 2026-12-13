/**
 * Buffer GraphQL API client (https://api.buffer.com, personal API key as a Bearer token).
 * Free plan: 10 scheduled posts per channel, 150 requests / 15 min, 600 / 24 h.
 *
 * Images are attached by public URL (`assets: [{ image: { url } }]`); Buffer copies the media to
 * its own storage when the post is created, so the URL only has to work at push time.
 *
 * The schema is introspected once per run (`schemaCheck`): the payload only uses fields the live
 * schema declares, and a missing field fails the post cleanly (logged) instead of guessing.
 */

export const BUFFER_URL = "https://api.buffer.com";

export interface Channel {
  id: string;
  name: string;
  service: string;
  type?: string | null;
  displayName?: string | null;
  isQueuePaused?: boolean | null;
  isDisconnected?: boolean | null;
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
      out.push(...r.channels);
    }
    return out;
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
    if (!image.some((x) => x.name === "url")) problems.push('ImageAssetInput has no "url"');
    this.schema = { createPost, image, instagram: fields(r.InstagramPostMetadataInput), tiktok: fields(r.TikTokPostMetadataInput), problems };
    return this.schema;
  }

  /** The createPost input for one channel (exported for tests and the dry run). */
  async buildInput(p: { channel: Pick<Channel, "id" | "service">; text: string; dueAt: Date; imageUrls: string[]; title: string; altTexts: string[] }) {
    const s = await this.schemaCheck();
    if (s.problems.length) throw new BufferError(`Buffer schema changed: ${s.problems.join("; ")}`);
    const has = (name: string) => s.createPost.some((f) => f.name === name);
    const input: Record<string, unknown> = {
      text: p.text,
      channelId: p.channel.id,
      mode: "customScheduled",
      dueAt: p.dueAt.toISOString(),
      assets: p.imageUrls.map((url, i) => ({
        image: s.image.some((f) => f.name === "metadata") ? { url, metadata: { altText: p.altTexts[i] ?? "Carousel slide" } } : { url },
      })),
    };
    if (has("schedulingType")) input.schedulingType = "automatic";
    if (has("needsApproval")) input.needsApproval = false;
    if (has("metadata")) {
      if (p.channel.service === "instagram") {
        if (!s.instagram) throw new BufferError("Buffer schema has no InstagramPostMetadataInput");
        input.metadata = { instagram: { type: "post", shouldShareToFeed: true } };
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
 * Creates the post on every channel; if any channel fails, deletes the ones already created so
 * nothing half-pushed stays in Buffer. Returns { channelId: bufferPostId }.
 */
export async function pushToChannels(
  client: BufferClient,
  channels: readonly Pick<Channel, "id" | "service">[],
  post: { text: string; dueAt: Date; imageUrls: string[]; title: string; altTexts: string[] },
): Promise<Record<string, string>> {
  const created: Record<string, string> = {};
  try {
    for (const ch of channels) {
      const input = await client.buildInput({ channel: ch, ...post });
      created[ch.id] = await client.createPost(input);
    }
    return created;
  } catch (e) {
    for (const id of Object.values(created)) await client.deletePost(id).catch(() => {});
    throw e;
  }
}
