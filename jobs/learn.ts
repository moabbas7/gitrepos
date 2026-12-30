/**
 * Auto-learn loop (lib/learning/run.ts): reads post metrics from Buffer, scores the posts, adjusts
 * the theme and hook weights, and writes the insights and brief sheets of the Excel log.
 * Run by the `learn` workflow, which the gitrepos-cron Worker dispatches at about 02:00 UK.
 *
 *   npx tsx jobs/learn.ts                      (LEARN_DRY_RUN=1: read and report, write nothing)
 *   npx tsx jobs/learn.ts backups              (lists the workbook backups in D1)
 *   npx tsx jobs/learn.ts export-backup <id>   (saves one to .data/, by hand only)
 *
 * Env: BUFFER_API_KEY, GDRIVE_SA_KEY, GDRIVE_REELS_FOLDER_ID, GDRIVE_REELS_LOG_FILE_ID, Cloudflare
 * D1 credentials, optional CF_ANALYTICS_TOKEN (Account Analytics: Read). The repo and its logs are
 * public: only counts and statuses are printed, all through redact().
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANNELS } from "@/lib/channels/config";
import { briefPart } from "@/lib/competitors/part";
import { learningConfig } from "@/lib/learning/config";
import { DRIVE_WRITE_SCOPE, driveLogFile } from "@/lib/learning/log-write";
import { reportLines, runLearning, type LearnDeps } from "@/lib/learning/run";
import { listBackups, loadBackup } from "@/lib/learning/store";
import { latestVisits } from "@/lib/learning/visits";
import { driveToken, parseServiceAccountKey } from "@/lib/reels/drive";
import { redact, registerSecret } from "@/lib/reels/redact";
import { SITE_URL } from "@/lib/site";
import { BufferClient } from "@/lib/social/buffer";
import { parseReelsConfig } from "@/lib/reels/config";
import { SOCIAL } from "@/lib/social/config";
import { config } from "./lib/config"; // loads .env.local for local runs
import { openJobDb } from "./lib/db";
import { GitHub } from "./lib/github";
import { runJob } from "./lib/job-run";
import { reelIdeas } from "./lib/reel-ideas";
import { registerReelSecrets } from "./lib/reels-drive";

function summary(lines: string[]) {
  const md = redact(lines.join("\n"));
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

function deps(db: LearnDeps["db"], dryRun: boolean): LearnDeps {
  const env = process.env;
  const [folderId, fileId] = [(env.GDRIVE_REELS_FOLDER_ID ?? "").trim(), (env.GDRIVE_REELS_LOG_FILE_ID ?? "").trim()];
  const now = () => new Date();
  let token: Promise<string> | null = null;
  const analytics = (env.CF_ANALYTICS_TOKEN ?? "").trim();
  return {
    db,
    cfg: learningConfig(),
    now,
    sleep: (ms) => new Promise<void>((ok) => setTimeout(ok, ms)),
    dryRun,
    buffer: env.BUFFER_API_KEY ? new BufferClient({ apiKey: env.BUFFER_API_KEY }) : null,
    channels: { instagram: SOCIAL.channels.find((c) => c.service === "instagram")?.id, tiktok: CHANNELS.tiktok.id ?? undefined, youtube: CHANNELS.youtube.id ?? undefined },
    log: env.GDRIVE_SA_KEY && folderId && fileId ? driveLogFile({ folderId, fileId, token: () => (token ??= driveToken(parseServiceAccountKey(env.GDRIVE_SA_KEY), { scope: DRIVE_WRITE_SCOPE })) }) : null,
    visits: analytics && config.cfAccountId ? (at) => latestVisits({ account: config.cfAccountId, token: analytics, host: new URL(SITE_URL).host, now: at }) : null,
    ideas: (themes) => reelIdeas(db, new GitHub(), now(), themes),
    competitors: (day) => briefPart(db, day),
    plan: { social: SOCIAL, reels: parseReelsConfig(JSON.parse(readFileSync("config/reels.json", "utf8"))) },
  };
}

async function backups(id?: string) {
  const db = await openJobDb();
  try {
    if (!id) return console.log((await listBackups(db.ops)).join("\n") || "no backups");
    const bytes = await loadBackup(db.ops, id);
    if (!bytes) throw new Error(`no backup ${id}`);
    mkdirSync(".data", { recursive: true });
    const file = join(".data", `insta-log-${id.replace(/[^0-9TZ]/g, "-")}.xlsx`);
    writeFileSync(file, bytes);
    console.log(`saved ${file} (git-ignored: keep it out of the public repo)`);
  } finally {
    await db.close();
  }
}

async function cli() {
  registerReelSecrets(process.env);
  registerSecret(process.env.CF_ANALYTICS_TOKEN, "analytics token");
  registerSecret(process.env.CLOUDFLARE_ACCOUNT_ID, "account id");
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "backups" || cmd === "export-backup") {
    if (process.env.GITHUB_ACTIONS) throw new Error("backups are only exported by hand, never in Actions");
    if (cmd === "export-backup" && !arg) throw new Error("usage: export-backup <id> (ids: npx tsx jobs/learn.ts backups)");
    return backups(cmd === "backups" ? undefined : arg);
  }
  if (process.env.LEARN_DRY_RUN === "1") {
    const db = await openJobDb();
    try {
      const r = await runLearning(deps(db.ops, true));
      summary(reportLines(r, true));
      process.exitCode = r.report.problems.length ? 1 : 0;
    } finally {
      await db.close();
    }
    return;
  }
  const r = await runJob("learn", async (ctx) => {
    try {
      const x = await runLearning(deps(ctx.jobDb.ops, false));
      ctx.meta.report = x.status;
      summary(reportLines(x, false));
      if (x.status !== "ok") ctx.setStatus("partial");
    } catch (e) {
      throw new Error(redact(e));
    }
  });
  process.exitCode = r.status === "success" ? 0 : 1;
}

if (process.argv[1]?.endsWith("learn.ts"))
  void cli().catch((e) => {
    console.error(redact(e));
    process.exitCode = 1;
  });
