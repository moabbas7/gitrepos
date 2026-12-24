/**
 * Google Drive, read-only, as a service account (scope drive.readonly; the account is shared on
 * the one handoff folder only). The JWT is signed with node:crypto: no Google SDK.
 *
 * Only the handoff folder and its children are touched: the log file must sit in the folder, a
 * reel's folder must be a direct child with the exact name (never a shortcut), and each of its
 * files must be a regular file with the exact name. Nothing is ever shared, converted or written.
 * (The learner writes two sheets of the log with a client of its own, lib/learning/log-write.ts.)
 * IDs never leave this module in messages (callers register them with redact()).
 */
import { createSign } from "node:crypto";
import { LOG_FILE_NAME, type LogRow } from "./rows";
import { registerSecret } from "./redact";

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/drive/v3";
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Buffer's single-request upload limit; reels are far smaller. */
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

/** Parses GDRIVE_SA_KEY. Errors never include the key's content. */
export function parseServiceAccountKey(raw: string | undefined): ServiceAccountKey {
  if (!raw?.trim()) throw new Error("GDRIVE_SA_KEY is not set");
  let j: Partial<ServiceAccountKey> & { type?: string };
  try {
    j = JSON.parse(raw);
  } catch {
    throw new Error("GDRIVE_SA_KEY is not valid JSON (paste the whole service-account key file)");
  }
  if (j.type !== "service_account" || typeof j.client_email !== "string" || typeof j.private_key !== "string") {
    throw new Error("GDRIVE_SA_KEY is not a service-account key (needs type, client_email, private_key)");
  }
  registerSecret(j.private_key, "private key");
  return { client_email: j.client_email, private_key: j.private_key };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** Signed JWT assertion for the token endpoint. Exported for tests. */
export function jwtAssertion(key: ServiceAccountKey, now: Date, scope = DRIVE_SCOPE): string {
  const iat = Math.floor(now.getTime() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: key.client_email, scope, aud: TOKEN_URL, iat, exp: iat + 3600 }));
  const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key.private_key);
  return `${head}.${claims}.${b64url(sig)}`;
}

export async function driveToken(key: ServiceAccountKey, opts: { fetchImpl?: typeof fetch; now?: Date; scope?: string } = {}): Promise<string> {
  const f = opts.fetchImpl ?? fetch;
  const res = await f(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwtAssertion(key, opts.now ?? new Date(), opts.scope) }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) throw new Error(`Google sign-in failed (HTTP ${res.status}${body.error ? `: ${body.error}` : ""})`);
  registerSecret(body.access_token, "token");
  return body.access_token;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  size?: string;
  trashed?: boolean;
}

const FIELDS = "id,name,mimeType,parents,size,trashed";
const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

export class Drive {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(path: string, params: Record<string, string>): Promise<Response> {
    const url = `${API}${path}?${new URLSearchParams({ supportsAllDrives: "true", ...params })}`;
    const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(`Drive HTTP ${res.status}${j.error?.message ? `: ${j.error.message}` : ""}`);
    }
    return res;
  }

  async get(id: string): Promise<DriveFile> {
    return (await (await this.call(`/files/${encodeURIComponent(id)}`, { fields: FIELDS })).json()) as DriveFile;
  }

  /** Direct children of a folder with exactly this name (not trashed), any type. */
  async childrenNamed(folderId: string, name: string): Promise<DriveFile[]> {
    const r = await this.call("/files", {
      q: `${q(folderId)} in parents and name = ${q(name)} and trashed = false`,
      fields: `files(${FIELDS})`,
      pageSize: "10",
      includeItemsFromAllDrives: "true",
    });
    return ((await r.json()) as { files?: DriveFile[] }).files ?? [];
  }

  /** The file's own bytes (never an export or a conversion). */
  async download(id: string): Promise<Buffer> {
    return Buffer.from(await (await this.call(`/files/${encodeURIComponent(id)}`, { alt: "media" })).arrayBuffer());
  }
}

export type DriveLike = Pick<Drive, "get" | "childrenNamed" | "download">;

/** The log workbook's original .xlsx bytes, after checking it is the right file in the folder. */
export async function downloadLog(drive: DriveLike, fileId: string, folderId: string): Promise<Buffer> {
  const f = await drive.get(fileId);
  if (f.name !== LOG_FILE_NAME) throw new Error(`the log file is named "${f.name}", expected ${LOG_FILE_NAME}`);
  if (f.mimeType !== XLSX_MIME) throw new Error(`the log file is ${f.mimeType}, not an .xlsx workbook (it must not be converted to Google Sheets)`);
  if (f.trashed) throw new Error("the log file is in the trash");
  if (!f.parents?.includes(folderId)) throw new Error("the log file is not in the handoff folder");
  return drive.download(fileId);
}

export interface ReelFiles {
  video: Buffer;
  videoName: string;
  caption: string;
  link: string;
}

/** Exactly one regular (non-Google, non-folder, non-shortcut) file with this name in the folder. */
async function onlyFile(drive: DriveLike, folderId: string, folder: string, name: string): Promise<DriveFile> {
  const files = await drive.childrenNamed(folderId, name);
  if (files.length !== 1) throw new Error(`${folder}/${name}: expected exactly one file, found ${files.length}`);
  const f = files[0];
  if (f.mimeType.startsWith("application/vnd.google-apps.")) throw new Error(`${folder}/${name} is a ${f.mimeType.split(".").pop()}, not a regular file`);
  return f;
}

/** A READY row's folder and files, downloaded. Throws with a reason on anything unexpected. */
export async function downloadReel(drive: DriveLike, folderId: string, row: LogRow): Promise<ReelFiles> {
  const folders = await drive.childrenNamed(folderId, row.folder);
  if (folders.length !== 1) throw new Error(`expected exactly one folder named ${row.folder}, found ${folders.length}`);
  if (folders[0].mimeType !== FOLDER_MIME) throw new Error(`${row.folder} is not a folder (${folders[0].mimeType}); shortcuts are not followed`);
  const dir = folders[0].id;
  registerSecret(dir, "folder id");
  const [v, c, l] = [
    await onlyFile(drive, dir, row.folder, row.video_file),
    await onlyFile(drive, dir, row.folder, row.caption_file),
    await onlyFile(drive, dir, row.folder, row.link_file),
  ];
  for (const f of [v, c, l]) registerSecret(f.id, "file id");
  const size = Number(v.size ?? 0);
  if (!size) throw new Error(`${row.folder}/${row.video_file} is empty`);
  if (size > MAX_VIDEO_BYTES) throw new Error(`${row.folder}/${row.video_file} is ${Math.round(size / 1048576)} MB (limit 100 MB)`);
  const [video, caption, link] = [await drive.download(v.id), await drive.download(c.id), await drive.download(l.id)];
  return { video, videoName: row.video_file, caption: caption.toString("utf8"), link: link.toString("utf8") };
}
