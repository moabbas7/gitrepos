/**
 * The few YouTube Data API calls the long-form video needs, with the two scopes it has
 * (youtube.upload, youtube.readonly). The upload is resumable; its result is one of:
 *   uploaded: YouTube answered with the video's id
 *   failed:   YouTube certainly has no complete video (refused, or bytes are missing)
 *   unclear:  every byte was sent but the answer was lost. Never upload again; look for the tag.
 * No error text ever contains a token.
 */
import { registerSecret } from "@/lib/reels/redact";
import type { InsertBody } from "./meta";

const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD = "https://www.googleapis.com/upload/youtube/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** Must be a multiple of 256 KB. */
export const CHUNK = 32 * 1024 * 1024;

export interface YoutubeKeys {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface VideoState {
  id: string;
  title: string;
  tags: string[];
  privacy: string;
  publishAt: string | null;
  /** uploaded | processed | failed | rejected | deleted */
  uploadStatus: string;
  reason: string | null;
  /** processing | succeeded | failed | terminated */
  processing: string | null;
  seconds: number | null;
}

/** failed.status: YouTube's HTTP status when it refused the upload (a 4xx won't change on retry). */
export type UploadResult = { kind: "uploaded"; id: string } | { kind: "failed"; message: string; status?: number } | { kind: "unclear"; message: string };

/** Reads bytes [from, to) of the file. */
export type ReadRange = (from: number, to: number) => Promise<Uint8Array>;

export class YoutubeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** "PT10M5S" -> 605 */
export function isoSeconds(d: string | undefined): number | null {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d ?? "");
  return m && d !== "P" ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0) : null;
}

async function problem(res: Response): Promise<YoutubeError> {
  const text = await res.text().catch(() => "");
  let reason: string | undefined;
  let message = "";
  try {
    const j = JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[] } | string; error_description?: string };
    if (typeof j.error === "string") {
      reason = j.error;
      message = j.error_description ?? "";
    } else {
      reason = j.error?.errors?.[0]?.reason;
      message = j.error?.message ?? "";
    }
  } catch {
    /* not JSON: the status says enough */
  }
  return new YoutubeError(`YouTube answered HTTP ${res.status}${reason ? ` ${reason}` : ""}${message ? `: ${message.replace(/<[^>]+>/g, "").slice(0, 200)}` : ""}`, res.status, reason);
}

export class Youtube {
  private token: { value: string; until: number } | null = null;
  private readonly f: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: { keys: YoutubeKeys; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; chunk?: number }) {
    this.f = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    registerSecret(o.keys.clientSecret, "YOUTUBE_CLIENT_SECRET");
    registerSecret(o.keys.refreshToken, "YOUTUBE_REFRESH_TOKEN");
  }

  private async bearer(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const res = await this.f(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.o.keys.clientId, client_secret: this.o.keys.clientSecret, refresh_token: this.o.keys.refreshToken, grant_type: "refresh_token" }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const e = await problem(res);
      throw new YoutubeError(e.reason === "invalid_grant" ? "Google no longer accepts YOUTUBE_REFRESH_TOKEN: run `npm run youtube:auth` again and update the secret" : `could not sign in to YouTube (${e.message})`, res.status, e.reason);
    }
    const j = (await res.json()) as { access_token: string; expires_in: number };
    registerSecret(j.access_token, "YouTube access token");
    this.token = { value: j.access_token, until: Date.now() + (j.expires_in - 120) * 1000 };
    return j.access_token;
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let err: Error;
      try {
        const res = await this.f(`${API}/${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${await this.bearer()}` }, signal: AbortSignal.timeout(30_000) });
        if (res.ok) return (await res.json()) as T;
        err = await problem(res);
        if (res.status < 500 && res.status !== 429) throw err;
      } catch (e) {
        err = e as Error;
        if (err instanceof YoutubeError && err.status && err.status < 500 && err.status !== 429) throw err;
      }
      if (attempt >= 2) throw err;
      await this.sleep(5_000 * (attempt + 1));
    }
  }

  private async mine(): Promise<{ handle: string; uploads: string }> {
    const r = await this.get<{ items?: { snippet: { customUrl?: string }; contentDetails: { relatedPlaylists: { uploads: string } } }[] }>("channels", { part: "snippet,contentDetails", mine: "true" });
    const c = r.items?.[0];
    if (!c) throw new YoutubeError("this Google account has no YouTube channel");
    return { handle: (c.snippet.customUrl ?? "").replace(/^@/, "").toLowerCase(), uploads: c.contentDetails.relatedPlaylists.uploads };
  }

  /** Throws unless the keys belong to @handle. */
  async checkChannel(handle: string): Promise<void> {
    const c = await this.mine();
    if (c.handle !== handle.toLowerCase()) throw new YoutubeError(`the YouTube keys belong to @${c.handle || "(no handle)"}, not @${handle}`);
  }

  async videos(ids: readonly string[]): Promise<VideoState[]> {
    if (!ids.length) return [];
    const r = await this.get<{
      items?: {
        id: string;
        snippet: { title: string; tags?: string[] };
        status: { privacyStatus: string; publishAt?: string; uploadStatus: string; failureReason?: string; rejectionReason?: string };
        contentDetails?: { duration?: string };
        processingDetails?: { processingStatus?: string; processingFailureReason?: string };
      }[];
    }>("videos", { part: "snippet,status,contentDetails,processingDetails", id: ids.join(","), maxResults: "50" });
    return (r.items ?? []).map((v) => ({
      id: v.id,
      title: v.snippet.title,
      tags: v.snippet.tags ?? [],
      privacy: v.status.privacyStatus,
      publishAt: v.status.publishAt ?? null,
      uploadStatus: v.status.uploadStatus,
      reason: v.status.failureReason ?? v.status.rejectionReason ?? v.processingDetails?.processingFailureReason ?? null,
      processing: v.processingDetails?.processingStatus ?? null,
      seconds: isoSeconds(v.contentDetails?.duration) || null,
    }));
  }

  /** The channel's newest 50 uploads, private ones included: the one with this tag, or null. */
  async findByTag(tag: string): Promise<VideoState | null> {
    const { uploads } = await this.mine();
    let ids: string[];
    try {
      const r = await this.get<{ items?: { contentDetails: { videoId: string } }[] }>("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: "50" });
      ids = (r.items ?? []).map((i) => i.contentDetails.videoId);
    } catch (e) {
      // A channel without any upload has no such playlist yet.
      if (e instanceof YoutubeError && e.status === 404) return null;
      throw e;
    }
    return (await this.videos(ids)).find((v) => v.tags.includes(tag)) ?? null;
  }

  async upload(body: InsertBody, size: number, read: ReadRange, o: { notify: boolean }): Promise<UploadResult> {
    let session: string;
    try {
      const res = await this.f(`${UPLOAD}/videos?${new URLSearchParams({ uploadType: "resumable", part: "snippet,status,paidProductPlacementDetails", notifySubscribers: String(o.notify) })}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await this.bearer()}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(size), "X-Upload-Content-Type": "video/mp4" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) return { kind: "failed", message: (await problem(res)).message, status: res.status };
      session = res.headers.get("location") ?? "";
      if (!/^https:\/\/[a-z0-9.-]+\.googleapis\.com\//.test(session)) return { kind: "failed", message: "YouTube gave no upload address" };
    } catch (e) {
      // No bytes were sent, so there is no video.
      return { kind: "failed", message: `the upload could not be started: ${(e as Error).message}` };
    }
    registerSecret(session, "upload address");

    const step = this.o.chunk ?? CHUNK;
    const pause = (n: number) => this.sleep(Math.min(5_000 * 2 ** n, 60_000));
    let at = 0;
    let sentAll = false;
    let last = "";
    let refused: number | undefined;
    /** After a failure, first ask how much arrived. */
    let ask = false;
    for (let failures = 0; failures < 6; ) {
      const to = Math.min(at + step, size);
      let res: Response;
      try {
        const bytes = ask ? null : await read(at, to);
        if (bytes && to === size) sentAll = true;
        res = await this.f(session, {
          method: "PUT",
          headers: bytes ? { "Content-Range": `bytes ${at}-${to - 1}/${size}`, "Content-Type": "video/mp4" } : { "Content-Range": `bytes */${size}` },
          ...(bytes ? { body: bytes as BodyInit } : {}),
          signal: AbortSignal.timeout(600_000),
        });
      } catch (e) {
        last = (e as Error).message;
        ask = true;
        await pause(++failures);
        continue;
      }
      if (res.status === 200 || res.status === 201) {
        const id = ((await res.json().catch(() => null)) as { id?: string } | null)?.id;
        return id ? { kind: "uploaded", id } : { kind: "unclear", message: "YouTube took the file but sent no video id" };
      }
      if (res.status === 308) {
        const range = /bytes=0-(\d+)/.exec(res.headers.get("range") ?? "");
        const have = range ? Number(range[1]) + 1 : 0;
        if (have < size) sentAll = false; // bytes are missing for certain
        const asked = ask;
        ask = have >= size;
        if (have > at) failures = 0;
        else if (!asked || ask) await pause(++failures);
        at = Math.min(have, size);
        continue;
      }
      last = (await problem(res)).message;
      if (res.status < 500 && res.status !== 429 && res.status !== 408) {
        refused = res.status;
        break;
      }
      ask = true;
      await pause(++failures);
    }
    return sentAll ? { kind: "unclear", message: `the whole file was sent, but no answer came back (${last || "no response"})` } : { kind: "failed", message: `the upload stopped at ${Math.round(at / 1e6)} of ${Math.round(size / 1e6)} MB (${last || "no progress"})`, ...(refused ? { status: refused } : {}) };
  }

  /** Null when set; otherwise why not. */
  async setThumbnail(id: string, jpg: Buffer): Promise<string | null> {
    try {
      const res = await this.f(`${UPLOAD}/thumbnails/set?${new URLSearchParams({ videoId: id, uploadType: "media" })}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await this.bearer()}`, "Content-Type": "image/jpeg" },
        body: new Uint8Array(jpg),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return null;
      const e = await problem(res);
      return res.status === 403 ? `${e.message}. Custom thumbnails need a phone-verified channel: youtube.com/verify` : e.message;
    } catch (e) {
      return (e as Error).message;
    }
  }
}
