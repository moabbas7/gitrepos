/**
 * Draft test for TikTok and YouTube (workflow channels.yml, run by hand):
 *
 *   npx tsx jobs/channels.ts <tiktok-carousel | tiktok-reel | youtube-reel>
 *
 * TikTok: one Buffer draft, read back and deleted. YouTube: the keys' channel and the Short it would
 * upload, nothing uploaded (lib/channels/draft-test.ts). The normal posts are made by
 * jobs/social.ts, jobs/extras.ts and jobs/reels.ts once a channel is live in config/channels.json.
 */
import { appendFileSync } from "node:fs";
import { CHANNELS } from "@/lib/channels/config";
import { DRAFT_TESTS, runDraftTest, type DraftTest } from "@/lib/channels/draft-test";
import { channelFinder } from "@/lib/channels/push";
import { Youtube } from "@/lib/longform/youtube";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { redact } from "@/lib/reels/redact";
import { SOCIAL } from "@/lib/social/config";
import "./lib/config"; // loads .env.local for local runs
import { main } from "./lib/job-run";
import { registerReelSecrets, reelsDrive } from "./lib/reels-drive";
import { loadSlides } from "./lib/social-branch";

async function cli() {
  const env = process.env;
  const test = process.argv[2] as DraftTest;
  if (!DRAFT_TESTS.includes(test)) {
    console.error(`usage: jobs/channels.ts <${DRAFT_TESTS.join(" | ")}>`);
    process.exit(2);
  }
  registerReelSecrets(env);
  await main("channels:draft", async (ctx) => {
    const lines = [`### Draft test: ${test}`, ""];
    const buffer = env.BUFFER_API_KEY ? new ReelBuffer({ apiKey: env.BUFFER_API_KEY }) : null;
    const keys = { clientId: env.YOUTUBE_CLIENT_ID ?? "", clientSecret: env.YOUTUBE_CLIENT_SECRET ?? "", refreshToken: env.YOUTUBE_REFRESH_TOKEN ?? "" };
    const youtube = keys.clientId && keys.clientSecret && keys.refreshToken ? new Youtube({ keys }) : null;
    const ok = await runDraftTest(
      {
        db: ctx.jobDb.ops,
        now: () => new Date(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        buffer,
        youtube,
        cfg: CHANNELS,
        find: channelFinder(buffer, CHANNELS, SOCIAL.channels.find((c) => c.service === "instagram")?.id ?? ""),
        report: (l) => lines.push(l),
      },
      test,
      { load: loadSlides, drive: reelsDrive(env) },
    );
    const md = redact(lines.join("\n"));
    console.log(md);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
    ctx.meta.draftTest = { test, result: ok ? "pass" : "fail" };
    if (!ok) throw new Error("draft test failed (see summary)");
  });
}

void cli().catch((e) => {
  console.error(redact(e));
  process.exitCode = 1;
});
