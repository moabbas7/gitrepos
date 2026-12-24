/**
 * Replaces the content of the one Excel log in Drive, safely:
 *   note the file's version -> download -> build -> back up to D1 -> version unchanged? -> upload ->
 *   read back. If someone changed it meanwhile, start again; after 3 tries give up.
 * Drive has no "only if unchanged" upload, so a gap of under a second is left between the last check
 * and the upload. The revision list afterwards shows whether anyone saved in it.
 */
import { createHash } from "node:crypto";
import { LOG_FILE_NAME } from "@/lib/reels/rows";
import { XLSX_MIME } from "@/lib/reels/drive";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
/** drive.file only covers files an app created or was handed by a picker, so an existing shared file
 * needs this scope. What the account can reach is still only what is shared with it. */
export const DRIVE_WRITE_SCOPE = "https://www.googleapis.com/auth/drive";
export const MAX_TRIES = 3;

export interface LogVersion {
  modifiedTime: string;
  headRevisionId: string | null;
  md5: string | null;
  canEdit: boolean;
}

export interface LogFile {
  version(): Promise<LogVersion>;
  download(): Promise<Buffer>;
  replace(bytes: Buffer): Promise<void>;
  revisions(): Promise<string[]>;
}

/** The log and nothing else: the only write there is replaces this file's bytes, as .xlsx. */
export function driveLogFile(o: { token: () => Promise<string>; fileId: string; folderId: string; fetchImpl?: typeof fetch }): LogFile {
  const f = o.fetchImpl ?? fetch;
  const call = async (base: string, path: string, params: Record<string, string>, init: RequestInit = {}) => {
    const res = await f(`${base}/files/${encodeURIComponent(o.fileId)}${path}?${new URLSearchParams({ supportsAllDrives: "true", ...params })}`, {
      ...init,
      headers: { Authorization: `Bearer ${await o.token()}`, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(`Drive HTTP ${res.status}${j.error?.message ? `: ${j.error.message}` : ""}`);
    }
    return res;
  };
  return {
    async version() {
      const r = (await (await call(API, "", { fields: "name,mimeType,parents,trashed,modifiedTime,headRevisionId,md5Checksum,capabilities(canModifyContent,canEdit)" })).json()) as {
        name: string;
        mimeType: string;
        parents?: string[];
        trashed?: boolean;
        modifiedTime: string;
        headRevisionId?: string;
        md5Checksum?: string;
        capabilities?: { canModifyContent?: boolean; canEdit?: boolean };
      };
      if (r.name !== LOG_FILE_NAME) throw new Error(`the log file is named "${r.name}", expected ${LOG_FILE_NAME}`);
      if (r.mimeType !== XLSX_MIME) throw new Error(`the log file is ${r.mimeType}, not an .xlsx workbook`);
      if (r.trashed) throw new Error("the log file is in the trash");
      if (!r.parents?.includes(o.folderId)) throw new Error("the log file is not in the handoff folder");
      return { modifiedTime: r.modifiedTime, headRevisionId: r.headRevisionId ?? null, md5: r.md5Checksum ?? null, canEdit: (r.capabilities?.canModifyContent ?? r.capabilities?.canEdit) === true };
    },
    async download() {
      return Buffer.from(await (await call(API, "", { alt: "media" })).arrayBuffer());
    },
    async replace(bytes) {
      await call(UPLOAD, "", { uploadType: "media", fields: "id" }, { method: "PATCH", headers: { "Content-Type": XLSX_MIME }, body: new Uint8Array(bytes) });
    },
    async revisions() {
      const out: string[] = [];
      let pageToken = "";
      do {
        const r = (await (await call(API, "/revisions", { fields: "nextPageToken,revisions(id)", pageSize: "1000", ...(pageToken ? { pageToken } : {}) })).json()) as { revisions?: { id: string }[]; nextPageToken?: string };
        out.push(...(r.revisions ?? []).map((x) => x.id));
        pageToken = r.nextPageToken ?? "";
      } while (pageToken);
      return out;
    },
  };
}

const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");
const same = (a: LogVersion, b: LogVersion) => a.modifiedTime === b.modifiedTime && a.headRevisionId === b.headRevisionId && a.md5 === b.md5;

export interface WriteResult {
  status: "written" | "gave up" | "nothing to write";
  tries: number;
  /** Something Mir should know although the write itself went through. */
  warning?: string;
}

export async function writeLog(o: {
  file: LogFile;
  /** Null: nothing to write. */
  build: (current: Buffer) => Buffer | null;
  backup: (id: string, bytes: Buffer) => Promise<void>;
  dropBackup: (id: string) => Promise<void>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}): Promise<WriteResult> {
  for (let tries = 1; tries <= MAX_TRIES; tries++) {
    if (tries > 1) await o.sleep(20_000);
    const before = await o.file.version();
    if (!before.canEdit) throw new Error(`the service account can't edit ${LOG_FILE_NAME}: share that file with it as Editor`);
    const old = await o.file.download();
    if (before.md5 && before.md5 !== md5(old)) continue; // changed while downloading
    const next = o.build(old);
    if (!next) return { status: "nothing to write", tries };
    const id = o.now().toISOString();
    await o.backup(id, old);
    if (!same(before, await o.file.version())) {
      await o.dropBackup(id);
      continue;
    }
    let sent: unknown = null;
    try {
      await o.file.replace(next);
    } catch (e) {
      sent = e; // a timeout may still have gone through: the checksum below decides
    }
    const after = await o.file.version();
    if (after.md5 !== md5(next)) {
      if (sent) throw sent;
      return { status: "written", tries, warning: `the log changed again right after our write (or Drive stored something else); the version before it is backup ${id}` };
    }
    const ids = await o.file.revisions().catch(() => null);
    const i = ids && after.headRevisionId ? ids.indexOf(after.headRevisionId) : -1;
    if (ids && i > 0 && before.headRevisionId && ids[i - 1] !== before.headRevisionId)
      return { status: "written", tries, warning: "someone saved the log in the moment before our write: their version is in Drive, right-click the file, Manage versions" };
    return { status: "written", tries };
  }
  return { status: "gave up", tries: MAX_TRIES };
}
