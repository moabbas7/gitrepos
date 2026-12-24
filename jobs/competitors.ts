/**
 * Competitors part of the learning run (lib/competitors/run.ts). Three steps of learn.yml, all
 * allowed to fail:
 *
 *   npx tsx jobs/competitors.ts due             which accounts to read today (GITHUB_OUTPUT: accounts, posts)
 *   jobs/competitors/read.py                    reads them, logged out, in a container without secrets
 *   npx tsx jobs/competitors.ts run <out.json>  stores the posts, reads the trending page, writes the text
 *
 * The learning step then adds the stored text to the brief. LEARN_DRY_RUN=1: nothing is written.
 * Env: Cloudflare D1 credentials, GEMINI_API_KEY (optional: numbers only without it). The Actions
 * log is public: only counts, methods and fixed reason codes are printed.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { competitorsConfig } from "@/lib/competitors/config";
import { competitorLines, dueAccounts, runCompetitors } from "@/lib/competitors/run";
import { readSite } from "@/lib/competitors/site";
import type { Db } from "@/lib/db/types";
import { redact, registerSecret } from "@/lib/reels/redact";
import { CONTENT_FILTER } from "@/lib/social/config";
import { config } from "./lib/config"; // loads .env.local for local runs
import { openJobDb } from "./lib/db";
import { runJob } from "./lib/job-run";
import { registerReelSecrets } from "./lib/reels-drive";

const dryRun = process.env.LEARN_DRY_RUN === "1";

async function due() {
  const cfg = competitorsConfig();
  const db = await openJobDb();
  try {
    const accounts = await dueAccounts(db.ops, cfg, new Date(), dryRun);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `accounts=${accounts.join(" ")}\nposts=${cfg.posts}\n`);
    console.log(accounts.length ? `to read: ${accounts.join(" ")}` : "nothing to read (switched off, or already tried today)");
  } finally {
    await db.close();
  }
}

function readOutput(path: string | undefined): unknown {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // half-written: the reader was cut off
  }
}

async function run(db: Db, path: string | undefined) {
  const r = await runCompetitors({ db, cfg: competitorsConfig(), now: () => new Date(), dryRun, output: readOutput(path), site: (url) => readSite(url, config.userAgent), filter: CONTENT_FILTER });
  const md = redact(competitorLines(r, dryRun).join("\n"));
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n\n`);
  return r;
}

async function cli() {
  registerReelSecrets(process.env);
  registerSecret(config.geminiApiKey, "gemini key");
  registerSecret(process.env.CLOUDFLARE_ACCOUNT_ID, "account id");
  const [cmd, path] = process.argv.slice(2);
  if (cmd === "due") return due();
  if (cmd !== "run") throw new Error("usage: competitors.ts due | run <out.json>");
  if (dryRun) {
    const db = await openJobDb();
    try {
      await run(db.ops, path);
    } finally {
      await db.close();
    }
    return;
  }
  const r = await runJob("competitors", async (ctx) => {
    try {
      const x = await run(ctx.jobDb.ops, path);
      if (x?.reads.some((s) => s.status !== "ok")) ctx.setStatus("partial");
    } catch (e) {
      throw new Error(redact(e));
    }
  });
  process.exitCode = r.status === "failed" ? 1 : 0;
}

void cli().catch((e) => {
  console.error(redact(e));
  process.exitCode = 1;
});
