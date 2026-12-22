/** The reels handoff folder in Drive, for jobs/reels.ts and the draft test in jobs/channels.ts. */
import { Drive, downloadLog, downloadReel, driveToken, parseServiceAccountKey } from "@/lib/reels/drive";
import { registerSecret } from "@/lib/reels/redact";
import { LOG_SHEET, parseLog } from "@/lib/reels/rows";
import type { ReelsDeps } from "@/lib/reels/run";
import { readSheet } from "@/lib/reels/xlsx";

type Env = NodeJS.ProcessEnv;
const ids = (env: Env) => ({ folderId: (env.GDRIVE_REELS_FOLDER_ID ?? "").trim(), fileId: (env.GDRIVE_REELS_LOG_FILE_ID ?? "").trim() });

/** Everything redact() must hide. Call before anything is printed. */
export function registerReelSecrets(env: Env) {
  const { folderId, fileId } = ids(env);
  registerSecret(folderId, "folder id");
  registerSecret(fileId, "log file id");
  registerSecret(env.BUFFER_API_KEY, "buffer key");
  registerSecret(env.GDRIVE_SA_KEY, "service account key");
  registerSecret(env.CLOUDFLARE_API_TOKEN, "cloudflare token");
  registerSecret(env.GITHUB_TOKEN, "github token");
  registerSecret(env.DATA_PUSH_TOKEN, "github token");
}

/** Signs in on first use. */
export function reelsDrive(env: Env): ReelsDeps["drive"] {
  const { folderId, fileId } = ids(env);
  let drive: Drive | null = null;
  const getDrive = async () => {
    if (!folderId || !fileId) throw new Error("GDRIVE_REELS_FOLDER_ID and GDRIVE_REELS_LOG_FILE_ID must be set (Actions variables)");
    drive ??= new Drive(await driveToken(parseServiceAccountKey(env.GDRIVE_SA_KEY)));
    return drive;
  };
  return {
    log: async () => {
      const s = readSheet(await downloadLog(await getDrive(), fileId, folderId), LOG_SHEET);
      return parseLog(s.rows, s.date1904);
    },
    reel: async (row) => downloadReel(await getDrive(), folderId, row),
  };
}
