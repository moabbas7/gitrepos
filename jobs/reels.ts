/**
 * Instagram reels from Instinct's private Drive folder (config/reels.json, lib/reels/run.ts).
 * Run by the `reels` workflow, which the gitrepos-cron Worker dispatches every 10 minutes in each
 * slot's pickup window (evening 19:30–20:25 daily, morning 04:05–06:05 Tue/Thu/Sat/Sun, UK).
 *
 *   npx tsx jobs/reels.ts            (mode from config/reels.json; REELS_DRY_RUN=1 forces dry-run)
 *
 * Env: GDRIVE_SA_KEY (service-account JSON, drive.readonly), GDRIVE_REELS_FOLDER_ID and
 * GDRIVE_REELS_LOG_FILE_ID (Actions variables, never in the repo), BUFFER_API_KEY (draft/live),
 * YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN (Shorts, uploaded with the YouTube
 * API), Cloudflare D1 credentials. REELS_NOW: local testing only (pretend it's another time).
 * REELS_YOUTUBE_CATCH_UP=1 (manual runs): one catch-up Short, public at once, for each of today's
 * reels whose Short never went out (lib/channels/run.ts catchUpShorts).
 * Nothing secret is printed: every line goes through redact(), and the Drive IDs are registered
 * before use.
 *
 * The reel then also goes to TikTok (Buffer) and YouTube (YouTube API) (config/channels.json,
 * lib/channels/run.ts).
 */
import { appendFileSync, readFileSync } from "node:fs";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { parseReelsConfig } from "@/lib/reels/config";
import { CHANNELS } from "@/lib/channels/config";
import { channelFinder } from "@/lib/channels/push";
import { catchUpShorts, modesLine, runReelChannels } from "@/lib/channels/run";
import { Youtube } from "@/lib/longform/youtube";
import { redact } from "@/lib/reels/redact";
import { runReels } from "@/lib/reels/run";
import { SOCIAL } from "@/lib/social/config";
import "./lib/config"; // loads .env.local for local runs
import { runJob } from "./lib/job-run";
import { requestDeployOnlyRebuild } from "./lib/rebuild";
import { registerReelSecrets, reelsDrive } from "./lib/reels-drive";

function summary(lines: string[]) {
  const md = redact(lines.join("\n"));
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

async function cli() {
  const env = process.env;
  registerReelSecrets(env);

  const cfg = parseReelsConfig(JSON.parse(readFileSync("config/reels.json", "utf8")));
  const mode = env.REELS_DRY_RUN === "1" ? "dry-run" : cfg.mode;
  const lines: string[] = [];

  const drive = reelsDrive(env);
  const now = () => (env.REELS_NOW ? new Date(env.REELS_NOW) : new Date());
  const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

  const r = await runJob("reels", async (ctx) => {
    try {
      const res = await runReels({
        db: ctx.jobDb.ops,
        cfg,
        mode,
        now,
        sleep,
        drive,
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

  // TikTok and YouTube: a separate job run after Instagram's, whatever happened there.
  let channelsOk = true;
  if (mode === "live") {
    const out: string[] = [];
    const c = await runJob("reels:channels", async (ctx) => {
      out.push("", "### Reels: TikTok (Buffer) and YouTube (YouTube API)", "", `Modes: ${modesLine({ cfg: CHANNELS })}.`, "");
      try {
        const buffer = env.BUFFER_API_KEY ? new ReelBuffer({ apiKey: env.BUFFER_API_KEY }) : null;
        const instagramId = SOCIAL.channels.find((x) => x.service === "instagram")?.id ?? cfg.channel.id;
        const keys = { clientId: env.YOUTUBE_CLIENT_ID ?? "", clientSecret: env.YOUTUBE_CLIENT_SECRET ?? "", refreshToken: env.YOUTUBE_REFRESH_TOKEN ?? "" };
        const youtube = keys.clientId && keys.clientSecret && keys.refreshToken ? new Youtube({ keys, sleep }) : null;
        const deps = { db: ctx.jobDb.ops, now, sleep, buffer, youtube, cfg: CHANNELS, find: channelFinder(buffer, CHANNELS, instagramId), report: (l: string) => void out.push(l) };
        let bad = await runReelChannels(deps, cfg, drive);
        if (env.REELS_YOUTUBE_CATCH_UP === "1") {
          out.push("", "#### YouTube catch-up", "");
          bad += await catchUpShorts(deps, cfg, drive);
        }
        if (bad) ctx.setStatus("partial");
      } catch (e) {
        out.push(`**Error:** ${redact(e)}`);
        throw new Error(redact(e));
      } finally {
        summary(out);
      }
    });
    channelsOk = c.status === "success";
  }
  process.exitCode = r.status === "success" && channelsOk ? 0 : 1;
}

void cli().catch((e) => {
  console.error(redact(e));
  process.exitCode = 1;
});
