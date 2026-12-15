/**
 * Instagram reels from Instinct's private Drive folder (config/reels.json, lib/reels/run.ts).
 * Run by the `reels` workflow, which the gitrepos-cron Worker dispatches every 10 minutes in the
 * 19:30–20:25 UK pickup window.
 *
 *   npx tsx jobs/reels.ts            (mode from config/reels.json; REELS_DRY_RUN=1 forces dry-run)
 *
 * Env: GDRIVE_SA_KEY (service-account JSON, drive.readonly), GDRIVE_REELS_FOLDER_ID and
 * GDRIVE_REELS_LOG_FILE_ID (Actions variables, never in the repo), BUFFER_API_KEY (draft/live),
 * Cloudflare D1 credentials. REELS_NOW: local testing only (pretend it's another time).
 * Nothing secret is printed: every line goes through redact(), and the Drive IDs are registered
 * before use.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { parseReelsConfig } from "@/lib/reels/config";
import { Drive, downloadLog, downloadReel, driveToken, parseServiceAccountKey } from "@/lib/reels/drive";
import { redact, registerSecret } from "@/lib/reels/redact";
import { LOG_SHEET, parseLog } from "@/lib/reels/rows";
import { runReels } from "@/lib/reels/run";
import { readSheet } from "@/lib/reels/xlsx";
import "./lib/config"; // loads .env.local for local runs
import { runJob } from "./lib/job-run";
import { requestDeployOnlyRebuild } from "./lib/rebuild";

function summary(lines: string[]) {
  const md = redact(lines.join("\n"));
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

async function cli() {
  const env = process.env;
  const folderId = (env.GDRIVE_REELS_FOLDER_ID ?? "").trim();
  const fileId = (env.GDRIVE_REELS_LOG_FILE_ID ?? "").trim();
  registerSecret(folderId, "folder id");
  registerSecret(fileId, "log file id");
  registerSecret(env.BUFFER_API_KEY, "buffer key");
  registerSecret(env.GDRIVE_SA_KEY, "service account key");
  registerSecret(env.CLOUDFLARE_API_TOKEN, "cloudflare token");
  registerSecret(env.GITHUB_TOKEN, "github token");
  registerSecret(env.DATA_PUSH_TOKEN, "github token");

  const cfg = parseReelsConfig(JSON.parse(readFileSync("config/reels.json", "utf8")));
  const mode = env.REELS_DRY_RUN === "1" ? "dry-run" : cfg.mode;
  const lines: string[] = [];

  let drive: Drive | null = null;
  const getDrive = async () => {
    if (!folderId || !fileId) throw new Error("GDRIVE_REELS_FOLDER_ID and GDRIVE_REELS_LOG_FILE_ID must be set (Actions variables)");
    drive ??= new Drive(await driveToken(parseServiceAccountKey(env.GDRIVE_SA_KEY)));
    return drive;
  };

  const r = await runJob("reels", async (ctx) => {
    try {
      const res = await runReels({
        db: ctx.jobDb.ops,
        cfg,
        mode,
        now: () => (env.REELS_NOW ? new Date(env.REELS_NOW) : new Date()),
        sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
        drive: {
          log: async () => {
            const s = readSheet(await downloadLog(await getDrive(), fileId, folderId), LOG_SHEET);
            return parseLog(s.rows, s.date1904);
          },
          reel: async (row) => downloadReel(await getDrive(), folderId, row),
        },
        // Dry-run never constructs a Buffer client, so it cannot make a Buffer call.
        buffer: mode === "dry-run" ? null : env.BUFFER_API_KEY ? new ReelBuffer({ apiKey: env.BUFFER_API_KEY }) : null,
        rebuild: async () => {
          const repo = env.GITHUB_REPOSITORY;
          const token = env.DATA_PUSH_TOKEN || env.GITHUB_TOKEN;
          return repo && token ? requestDeployOnlyRebuild({ repo, token, ref: env.GITHUB_REF_NAME || "main" }) : { action: "failed", reason: "GITHUB_REPOSITORY or a GitHub token is not set" };
        },
        report: (...l) => lines.push(...l),
      });
      ctx.meta.reelsMode = mode;
      ctx.meta.outcome = redact(res.outcome);
      if (res.failed) ctx.setStatus("partial");
    } catch (e) {
      lines.push("", `**Error:** ${redact(e)}`);
      throw new Error(redact(e));
    } finally {
      summary(lines);
    }
  });
  process.exitCode = r.status === "success" ? 0 : 1;
}

void cli().catch((e) => {
  console.error(redact(e));
  process.exitCode = 1;
});
