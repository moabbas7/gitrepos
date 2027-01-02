/**
 * Weekly long-form YouTube video (.github/workflows/longform.yml; README, "Long-form YouTube").
 *
 *   follow    look at videos already uploaded; once one is public: teaser, /latest
 *   topic     take the week's row, choose the format and repos      (nothing due: the run stops here)
 *   capture   pricing pages and pictures of the GitHub pages        (no secrets)
 *   script    prices, narration (Gemini), voice input
 *   (voice    jobs/longform/voice.py in a container, no secrets)
 *   teaser    a line more or less when the teaser misses 30–45 s, voiced again (up to 3 times);
 *             still wrong: the video goes out without a teaser      (no secrets)
 *   lipsync   mouth shapes for the cat (Rhubarb)                    (no secrets)
 *   browser   the browser Remotion draws with                       (no secrets)
 *   render    video, teaser, thumbnail, captions                    (no secrets)
 *   publish   what the mode allows: nothing, a private upload, or the scheduled upload
 *   fail      mark the row as failed when a step above failed
 *
 * The steps hand over through files in .data/longform (git-ignored). No video, picture or sound is
 * ever committed or kept as an artifact.
 */
import { execFile } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CHANNELS } from "@/lib/channels/config";
import type { Db } from "@/lib/db/types";
import { buildVideo, loadAvatars, thumbnail, type ReadmeShot } from "@/lib/longform/build";
import { LONGFORM, modeGate, type LongMode } from "@/lib/longform/config";
import { geminiAsk } from "@/lib/longform/gemini";
import { cueErrors, type Cue } from "@/lib/longform/lipsync";
import { chapterMarks, description } from "@/lib/longform/meta";
import { findPrice, replacedTool, savedPrices, TOOLS, usd, type PricePage } from "@/lib/longform/prices";
import { followVideo, openVideos, publishVideo, type PublishDeps } from "@/lib/longform/publish";
import { RENDER_BUDGET_MIN } from "@/lib/longform/render";
import { sampleScript, scriptErrors, tryCommand, writeScript, type RepoFacts, type Script } from "@/lib/longform/script";
import { claimVideo, getVideo, pastVideos, sampleId, savePrices, teasersOf, updateVideo, weekScripts, type VideoRow } from "@/lib/longform/store";
import { followTeasers, prepareTeasers, skipTeasers, type TeaserDeps } from "@/lib/longform/teaser";
import { teaserStep } from "@/lib/longform/teaser-fit";
import { inRenderWindow, weekFor } from "@/lib/longform/time";
import { clock, FPS, introErrors, srt, timingErrors, voiceInput, type Timings } from "@/lib/longform/timeline";
import { recentRepoIds, variantById, variantOrder, type Variant } from "@/lib/longform/topics";
import { Youtube } from "@/lib/longform/youtube";
import { ReelBuffer } from "@/lib/reels/buffer-video";
import { redact, registerSecret } from "@/lib/reels/redact";
import { CONTENT_FILTER, SOCIAL } from "@/lib/social/config";
import { pickRepos, type Candidate } from "@/lib/social/select";
import { config } from "./lib/config";
import { checkoutDataBranch, DataStore } from "./lib/data-store";
import { loadMeta, loadStars } from "./lib/files";
import { GitHub } from "./lib/github";
import { main, type JobContext } from "./lib/job-run";
import { requestDeployOnlyRebuild } from "./lib/rebuild";
import { gainingRows, themeCandidates, weeklyCandidates } from "./lib/social-data";
import { readmeToExcerpt } from "./lib/summary";
import { recheckReason } from "./social";

const DIR = process.env.LONGFORM_DIR || ".data/longform";
const at = (...p: string[]) => join(DIR, ...p);
const read = <T>(f: string): T => JSON.parse(readFileSync(at(f), "utf8")) as T;
const write = (f: string, v: unknown) => writeFileSync(at(f), typeof v === "string" ? v : JSON.stringify(v, null, 1));
const now = () => new Date();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const DAY = 86_400_000;

/** Goes to the log, the run's summary page and report.md (a public artifact): never a secret. */
function report(line: string) {
  const s = redact(line);
  console.log(s);
  mkdirSync(DIR, { recursive: true });
  appendFileSync(at("report.md"), `${s}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`);
}

/** A step with D1. The reason of a failure is kept for the `fail` step. */
const job = (name: string, fn: (ctx: JobContext) => Promise<void>) =>
  main(name, async (ctx) => {
    try {
      await fn(ctx);
    } catch (e) {
      throw new Error(failed(e));
    }
  });

function failed(e: unknown): string {
  const m = redact((e as Error)?.message ?? e).slice(0, 400);
  mkdirSync(DIR, { recursive: true });
  write("error.txt", m);
  report(`- **${process.argv[2]} failed**: ${m}`);
  return m;
}

/** topic.json: what the later steps work on. */
interface Topic {
  id: string;
  mode: LongMode;
  week: string;
  variant: string;
  /** Only the cold open, intro and first chapter. */
  sample: boolean;
  repos: RepoFacts[];
  /** Set when an earlier try already has a checked script: only the render is repeated. */
  script: Script | null;
}

const env = process.env;
function youtube(): Youtube | null {
  const keys = { clientId: env.YOUTUBE_CLIENT_ID ?? "", clientSecret: env.YOUTUBE_CLIENT_SECRET ?? "", refreshToken: env.YOUTUBE_REFRESH_TOKEN ?? "" };
  return keys.clientId && keys.clientSecret && keys.refreshToken ? new Youtube({ keys }) : null;
}
function buffer(): ReelBuffer | null {
  registerSecret(env.BUFFER_API_KEY, "BUFFER_API_KEY");
  return env.BUFFER_API_KEY ? new ReelBuffer({ apiKey: env.BUFFER_API_KEY }) : null;
}
const HANDLE = CHANNELS.youtube.handle;
const publishDeps = (db: Db): PublishDeps => ({ db, now, youtube: youtube(), cfg: LONGFORM, handle: HANDLE, report });
const teaserDeps = (db: Db): TeaserDeps => ({ db, now, sleep, buffer: buffer(), cfg: LONGFORM, channels: CHANNELS, instagramId: SOCIAL.channels[0].id, report });
const recheck = (db: Db, log: (...a: unknown[]) => void) => (row: Pick<VideoRow, "repos" | "variant">) =>
  recheckReason(db, { hist: {}, cache: {} }, new GitHub({ log }), JSON.parse(row.repos) as { id: number; fullName: string }[], now(), variantById(row.variant)?.theme ?? null);

// ---------------------------------------------------------------------------

async function follow() {
  // The first step of every run: start with an empty folder.
  rmSync(DIR, { recursive: true, force: true });
  await job("longform:follow", async (ctx) => {
    const d = publishDeps(ctx.db);
    let bad = 0;
    let published = false;
    const open = await openVideos(ctx.db, now());
    if (!open.length) ctx.log("no uploaded video is waiting for anything");
    for (const row of open) {
      try {
        const after = await followVideo(d, row, {
          recheck: recheck(ctx.db, ctx.log),
          thumb: async (r) => {
            const s = JSON.parse(r.script ?? "null") as Script | null;
            if (!s) throw new Error("the row has no script to draw the thumbnail from");
            return thumbnail(s, await loadAvatars(s.repos));
          },
        });
        if (after.problem || after.status === "ERROR" || after.status === "CHECK") bad++;
        if (after.status === "PUBLIC" && row.status !== "PUBLIC") published = true;
      } catch (e) {
        bad++;
        report(`- Video \`${row.id}\` (${row.mode}) could not be checked: ${redact((e as Error).message)}`);
      }
    }
    const live = await ctx.db.all<VideoRow>("SELECT * FROM longform_videos WHERE mode = 'live' AND status = 'PUBLIC' AND publish_at > ?", [new Date(now().getTime() - 3 * DAY).toISOString()]);
    for (const row of live) bad += await followTeasers(teaserDeps(ctx.db), row);
    if (published && env.GITHUB_REPOSITORY && env.DATA_PUSH_TOKEN) {
      const rb = await requestDeployOnlyRebuild({ repo: env.GITHUB_REPOSITORY, token: env.DATA_PUSH_TOKEN, ref: env.GITHUB_REF_NAME || "main" });
      report(`- Site rebuild for /latest: ${rb.action} (${rb.reason})`);
    }
    if (bad) ctx.setStatus("partial");
  });
}

/** The first id of the week without a finished private test, for a second test in the same week. */
async function freeId(db: Db, id: string, again: boolean): Promise<string> {
  for (let n = 1; n < 20; n++) {
    const x = n === 1 ? id : `${id}-${n}`;
    const row = await getVideo(db, x, "private");
    if (!row || !again || ["WORKING", "FAILED"].includes(row.status)) return x;
  }
  throw new Error("too many private tests this week");
}

/** The first free sample id of the week; a sample that failed is tried again under its own id. */
async function freeSampleId(db: Db, week: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const row = await getVideo(db, sampleId(week, n), "private");
    if (!row || row.status === "FAILED") return sampleId(week, n);
  }
  throw new Error("too many samples this week");
}

async function repoFacts(gh: GitHub, c: Candidate, gained: number, licence: string | null): Promise<RepoFacts | null> {
  const md = await gh.readme(`${c.owner}/${c.name}`);
  if (!md) return null;
  const readme = readmeToExcerpt(md, 1800);
  // Too short, or not in English: nothing a narrator could back up.
  const words = readme.match(/\b[a-z]{3,}\b/g)?.length ?? 0;
  const latin = (readme.match(/[\u0020-\u024f]/g)?.length ?? 0) / Math.max(readme.length, 1);
  if (words < 150 || latin < 0.9 || !/\b(the|and|with|for)\b/.test(readme)) return null;
  const hit = replacedTool([c.description, readme]);
  return {
    id: c.id, owner: c.owner, name: c.name, description: c.description, language: c.language, licence, topics: c.topics, avatarUrl: c.avatarUrl, stars: c.stars, gained, readme,
    command: tryCommand(md),
    replaces: hit ? { tool: hit.tool.name, quote: hit.quote } : null,
    price: null,
  };
}

/** Different paid apps first, then other repos; the given order otherwise. */
export function alternativesFirst(repos: readonly RepoFacts[]): RepoFacts[] {
  const seen = new Set<string>();
  const first = repos.filter((r) => r.replaces && !seen.has(r.replaces.tool) && !!seen.add(r.replaces.tool));
  return [...first, ...repos.filter((r) => !first.includes(r))];
}

async function chooseTopic(db: Db, row: VideoRow, log: (...a: unknown[]) => void): Promise<{ variant: Variant; repos: RepoFacts[] }> {
  if (env.GITHUB_ACTIONS) checkoutDataBranch();
  const store = new DataStore();
  const [hist, cache] = [loadStars(store), loadMeta(store)];
  const gh = new GitHub({ log });
  const past = await pastVideos(db, row.mode, row.id);
  const exclude = recentRepoIds(past, new Date(row.publish_at), LONGFORM.repeatDays);
  const rows = await gainingRows(db);
  const week = new Map(rows.map((r) => [r.id, r.gained_7d]));
  const memo = new Map<number, number>();
  // A topic whose script failed goes last on the next try.
  const order = variantOrder(past).sort((a, b) => Number(a.id === row.variant) - Number(b.id === row.variant));
  for (const v of order) {
    const set = v.theme
      ? await themeCandidates(rows, v.theme, hist, cache, gh, now(), { pool: 60, exclude, memo })
      : await weeklyCandidates(db, hist, cache, gh, new Date(now().getTime() - 7 * DAY), now(), 60, memo);
    const { picked, short } = pickRepos(set.candidates, { min: LONGFORM.repos.min, max: 24, exclude, contentFilter: CONTENT_FILTER });
    if (short) {
      report(`- ${v.id}: passed over, not enough repos that pass the checks`);
      continue;
    }
    const facts: RepoFacts[] = [];
    const wanted = v.family === "alternatives" ? 24 : LONGFORM.repos.max;
    for (const c of picked) {
      if (facts.length >= wanted) break;
      const f = await repoFacts(gh, c, v.theme ? (week.get(c.id) ?? 0) : c.gained, cache[c.id]?.licence ?? null);
      if (f) facts.push(f);
    }
    const repos = (v.family === "alternatives" ? alternativesFirst(facts) : facts).slice(0, LONGFORM.repos.max);
    if (repos.length >= LONGFORM.repos.min) return { variant: v, repos };
    report(`- ${v.id}: passed over, only ${repos.length} repos have a README long enough to explain`);
  }
  throw new Error("no format has enough good repos this week");
}

async function topic() {
  mkdirSync(DIR, { recursive: true });
  const gate = modeGate(LONGFORM.mode, env.LONGFORM_MODE);
  const byHand = !!env.LONGFORM_MODE && env.LONGFORM_MODE !== "config";
  if (!byHand && !inRenderWindow(now())) {
    report(`Nothing to render now: the weekly video (mode ${gate.mode}) is made from Saturday 10:00 to Sunday 14:00 UK. To test at any time, start this workflow with mode dry-run, private or sample.`);
    return;
  }
  await job("longform:topic", async (ctx) => {
    const w = weekFor(now(), LONGFORM);
    const id = gate.sample ? await freeSampleId(ctx.db, w.id) : gate.mode === "private" ? await freeId(ctx.db, w.id, byHand && env.LONGFORM_AGAIN === "true") : w.id;
    const row = await claimVideo(ctx.db, { id, mode: gate.mode, week: w.sunday, publishAt: w.publishAt }, now(), byHand);
    if (!row) {
      const old = await getVideo(ctx.db, id, gate.mode);
      report(`Nothing to do: \`${id}\` (${gate.mode}) is ${old?.status ?? "taken by another run"}${old?.note ? ` (${old.note})` : ""}.${byHand && gate.mode === "private" ? ' Tick "again" for another private test this week.' : ""}`);
      return;
    }
    write("state.json", { id, mode: gate.mode });
    report(`## ${id} (${gate.mode}${gate.sample ? ", sample" : ""})\n`);
    const sample = !!gate.sample;
    if (sample && env.LONGFORM_AGAIN !== "true") {
      // Another look at this week's newest script, so only the pictures change between two samples.
      const old = (await weekScripts(ctx.db, row.week)).find((x) => !scriptErrors(JSON.parse(x.script!) as Script, LONGFORM, now()).length);
      if (old) {
        Object.assign(row, { family: old.family, variant: old.variant, script: old.script, repos: old.repos });
        await updateVideo(ctx.db, row, { family: old.family, variant: old.variant, script: old.script, repos: old.repos, title: (JSON.parse(old.script!) as Script).title }, now());
      }
    } else if (sample) row.script = null;
    const stored = row.script ? (JSON.parse(row.script) as Script) : null;
    let t: Topic;
    if (stored && row.variant && !scriptErrors(stored, LONGFORM, now()).length) {
      report(`- Topic and script from the earlier try are used again: ${stored.title}`);
      t = { id, mode: gate.mode, week: row.week, variant: row.variant, sample, repos: [], script: stored };
    } else {
      const { variant, repos } = await chooseTopic(ctx.db, row, ctx.log);
      t = { id, mode: gate.mode, week: row.week, variant: variant.id, sample, repos, script: null };
      await updateVideo(ctx.db, row, { family: variant.family, variant: variant.id, script: null, repos: JSON.stringify(repos.map((r) => ({ id: r.id, fullName: `${r.owner}/${r.name}` }))) }, now());
      report(`- Topic: **${variant.subject}** (${variant.id}). Repos: ${repos.map((r) => `${r.owner}/${r.name}${r.replaces ? ` (alternative to ${r.replaces.tool})` : ""}`).join(", ")}`);
    }
    write("topic.json", t);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "go=true\n");
  });
}

async function capture() {
  const t = read<Topic>("topic.json");
  const { capture: run } = await import("./longform/capture");
  const wanted = new Set(t.repos.flatMap((r) => (r.replaces ? [r.replaces.tool] : [])));
  write("capture.json", await run({ tools: TOOLS.filter((x) => wanted.has(x.name)), repos: t.script?.repos ?? t.repos }, at("shots"), (m) => console.log(m)));
}

async function script() {
  registerSecret(config.geminiApiKey, "GEMINI_API_KEY");
  await job("longform:script", async (ctx) => {
    const t = read<Topic>("topic.json");
    const { pages } = read<{ pages: PricePage[] }>("capture.json");
    let s = t.script;
    if (!s) {
      const variant = variantById(t.variant)!;
      const byTool = new Map<string, NonNullable<RepoFacts["price"]>>();
      for (const page of pages) {
        const r = findPrice(TOOLS.find((x) => x.name === page.tool)!, page);
        if ("price" in r) byTool.set(page.tool, r.price);
        report(`- Price of ${page.tool}: ${"price" in r ? `${usd(r.price.usdMonth)} a month ("${r.price.quote}", ${r.price.url})` : `left out, ${r.reason}`}`);
      }
      await savePrices(ctx.db, [...byTool.values()]);
      // One repo per paid app gets the price, so nothing is counted twice.
      const repos = savedPrices(t.repos, byTool);
      s = await writeScript({ variant, repos, sunday: t.week, now: now() }, LONGFORM, geminiAsk({ apiKey: config.geminiApiKey, model: config.geminiModel, log: ctx.log }), (m) => report(`- ${m}`));
      await updateVideo(ctx.db, t, { script: JSON.stringify(s), title: s.title, repos: JSON.stringify(s.repos.map((r) => ({ id: r.id, fullName: `${r.owner}/${r.name}` }))) }, now());
    }
    // The whole script is stored; a sample goes on with its first part only.
    if (t.sample) s = sampleScript(s);
    write("script.json", s);
    write("voice.json", voiceInput(s, LONGFORM, t.sample));
    report(`- Script: **${s.title}**, ${s.words} words, ${s.repos.length} repos${s.total !== null ? `, ${usd(s.total)} a year in verified prices` : ""}`);
  });
}

/** The teaser never holds up the video: wrong length, a line more or less; still wrong, it is left out. */
async function teaser() {
  const t = read<Topic>("topic.json");
  if (t.sample) return;
  rmSync(at("voice-teaser.json"), { force: true });
  const skip = (reason: string) => {
    // Lip sync and render then leave the teaser out; publish says so on /health.
    write("teaser-skip.txt", reason);
    const v = read<ReturnType<typeof voiceInput>>("voice.json");
    write("voice.json", { ...v, tracks: v.tracks.filter((x) => x.name !== "teaser") });
    report(`- **Teaser left out**: ${reason}. The video goes out without it.`);
  };
  try {
    if (existsSync(at("teaser-skip.txt"))) return;
    if (env.LONGFORM_TEASER_SKIP) return skip(env.LONGFORM_TEASER_SKIP);
    const s = read<Script>("script.json");
    const { tries } = existsSync(at("teaser-fit.json")) ? read<{ tries: number }>("teaser-fit.json") : { tries: 0 };
    const timings = read<Timings>("voice/teaser.json");
    const step = teaserStep(s, timings, voiceInput(s, LONGFORM).tracks[1], tries);
    if (step.kind === "skip") return skip(step.reason);
    if (step.kind === "ok") {
      if (tries) report(`- Teaser: ${Math.round(timings.total)} s after ${tries === 1 ? "one more voicing" : `${tries} more voicings`}`);
      return;
    }
    const next = { ...s, teaser: step.lines };
    const v = voiceInput(next, LONGFORM);
    write("script.json", next);
    write("voice.json", v);
    write("voice-teaser.json", { voice: v.voice, tracks: v.tracks.filter((x) => x.name === "teaser") });
    write("teaser-fit.json", { tries: tries + 1 });
    report(`- ${step.note}`);
  } catch (e) {
    rmSync(at("voice-teaser.json"), { force: true });
    skip(`the teaser could not be checked: ${redact((e as Error)?.message ?? e).slice(0, 200)}`);
  }
}

/** Rhubarb Lip Sync (a downloaded program, RHUBARB) on both tracks; it also gets the spoken text. */
async function lipsync() {
  const bin = env.RHUBARB;
  if (!bin) throw new Error("RHUBARB must be the path of the rhubarb program");
  const { tracks } = read<ReturnType<typeof voiceInput>>("voice.json");
  await Promise.all(
    tracks.map(async (t) => {
      write(`voice/${t.name}.txt`, t.lines.map((l) => l.text).join("\n"));
      await promisify(execFile)(bin, ["-q", "-f", "json", "--extendedShapes", "GHX", "-d", at("voice", `${t.name}.txt`), "-o", at("voice", `${t.name}.mouth.json`), at("voice", `${t.name}.wav`)], { maxBuffer: 16e6 });
      const { total } = read<Timings>(`voice/${t.name}.json`);
      const cues = read<{ mouthCues: Cue[] }>(`voice/${t.name}.mouth.json`).mouthCues;
      const bad = cueErrors(cues, total);
      if (bad.length) throw new Error(`the lip sync of the ${t.name} is not right: ${bad.join("; ")}`);
      console.log(`${t.name}: ${cues.length} mouth cues`);
    }),
  );
}

async function browser() {
  const { ensureBrowser } = await import("@remotion/renderer");
  await ensureBrowser();
}

async function render() {
  const s = read<Script>("script.json");
  const t = read<Topic>("topic.json");
  const { shots, readmes } = read<{ shots: Record<number, string[]>; readmes: Record<number, ReadmeShot | null> }>("capture.json");
  const tracks = voiceInput(s, LONGFORM, t.sample).tracks;
  const track = (name: string) => ({ timings: read<Timings>(`voice/${name}.json`), cues: read<{ mouthCues: Cue[] }>(`voice/${name}.mouth.json`).mouthCues });
  const video = track("video");
  const teaser = t.sample || existsSync(at("teaser-skip.txt")) ? null : track("teaser");
  const bad = [...timingErrors(video.timings, tracks[0]), ...introErrors(s, video.timings), ...(teaser ? timingErrors(teaser.timings, tracks[1]) : [])];
  if (bad.length) throw new Error(`the voiceover is not right: ${bad.join("; ")}`);
  const b = await buildVideo({
    script: s,
    video,
    teaser,
    voiceDir: at("voice"),
    shots: s.repos.map((r) => (shots[r.id] ?? []).map((f) => at("shots", f))),
    readmes: s.repos.map((r) => {
      const m = readmes[r.id];
      return m ? { ...m, file: at("shots", m.file) } : null;
    }),
    avatars: await loadAvatars(s.repos),
    pronounce: LONGFORM.pronounce,
    handle: HANDLE,
    dir: DIR,
    log: console.log,
  });
  write("captions.srt", srt(s, video.timings));
  write("description.txt", description(s, video.timings));
  const chapter = s.segments[0].lines.length;
  report(
    [
      `- Video: ${b.video.width}×${b.video.height}, ${clock(b.video.seconds)}, ${Math.round(b.video.bytes / 1e6)} MB, ${b.video.loudness} LUFS, ${b.beats} beats, voice speed ${video.timings.speed?.toFixed(2)}`,
      `- Hook: claim said in ${video.timings.lines[0].end.toFixed(1)} s, first tool at ${video.timings.lines[chapter].start.toFixed(1)} s`,
      `- Render: ${b.minutes.toFixed(1)} min, ${b.speed.toFixed(1)} frames a second; a 12-minute video takes about ${Math.round((12 * 60 * FPS) / b.speed / 60)} min (goal: ${RENDER_BUDGET_MIN})${b.halved ? `. **${b.halved} tool parts were drawn at half the frame rate to save time**` : ""}`,
      ...(b.teaser ? [`- Teaser: ${b.teaser.width}×${b.teaser.height}, ${Math.round(b.teaser.seconds)} s, ${Math.round(b.teaser.bytes / 1e6)} MB`] : []),
      `- Thumbnail: ${Math.round(b.thumbBytes / 1000)} KB`,
      `- Pictures: ${s.repos.map((r) => `${r.name} ${(shots[r.id] ?? []).length}${readmes[r.id] ? " + README" : ""}`).join(", ")}`,
      `- Chapters: ${chapterMarks(s, video.timings).map((c) => `${clock(c.at)} ${c.label}`).join(" · ")}`,
    ].join("\n"),
  );
}

async function publish() {
  await job("longform:publish", async (ctx) => {
    const t = read<Topic>("topic.json");
    const s = read<Script>("script.json");
    const row = await getVideo(ctx.db, t.id, t.mode);
    if (!row) throw new Error(`${t.id} is not in longform_videos`);
    const file = at("video.mp4");
    const timings = read<Timings>("voice/video.json");
    const fd = openSync(file, "r");
    let status: VideoRow["status"];
    try {
      status = await publishVideo(
        { ...publishDeps(ctx.db), youtube: t.mode === "dry-run" ? null : youtube() },
        row,
        s,
        timings,
        {
          size: statSync(file).size,
          seconds: timings.total,
          thumb: readFileSync(at("thumb.jpg")),
          read: async (from, to) => {
            const b = Buffer.alloc(to - from);
            for (let n = 0; n < b.length; ) {
              const got = readSync(fd, b, n, b.length - n, from + n);
              if (!got) throw new Error("the video file is shorter than expected");
              n += got;
            }
            return b;
          },
        },
        () => recheck(ctx.db, ctx.log)(row),
      );
    } finally {
      closeSync(fd);
    }
    const skipped = existsSync(at("teaser-skip.txt")) ? readFileSync(at("teaser-skip.txt"), "utf8") : null;
    if (t.mode === "live" && ["UPLOADED", "PUBLIC", "CHECK"].includes(status)) {
      if (skipped) await skipTeasers(teaserDeps(ctx.db), row, s, skipped, HANDLE);
      else await prepareTeasers(teaserDeps(ctx.db), row, s, readFileSync(at("teaser.mp4")), HANDLE);
    }
    const after = await getVideo(ctx.db, t.id, t.mode);
    if (status !== "RENDERED" && !(status === "UPLOADED" || status === "PUBLIC")) ctx.setStatus("partial");
    else if (skipped || after?.problem || after?.thumbnail === "failed" || (await teasersOf(ctx.db, t.id)).some((x) => x.status === "ERROR")) ctx.setStatus("partial");
  });
}

async function fail() {
  if (!existsSync(at("state.json"))) return;
  await job("longform:fail", async (ctx) => {
    const key = read<{ id: string; mode: LongMode }>("state.json");
    const note = existsSync(at("error.txt")) ? readFileSync(at("error.txt"), "utf8") : `the "${env.LONGFORM_FAILED_STEP || "voice"}" step failed, see the run's log`;
    // Only a row nothing was sent for; an interrupted upload stays IN_FLIGHT and is looked up.
    if (await updateVideo(ctx.db, key, { status: "FAILED", note }, now(), "WORKING")) report(`- \`${key.id}\` (${key.mode}): **FAILED**: ${note}`);
  });
}

const STEPS: Record<string, () => Promise<void>> = { follow, topic, capture, script, teaser, lipsync, browser, render, publish, fail };

async function cli() {
  const step = STEPS[process.argv[2] ?? ""];
  if (!step) {
    console.error(`usage: jobs/longform.ts ${Object.keys(STEPS).join(" | ")}`);
    process.exit(2);
  }
  try {
    await step();
  } catch (e) {
    failed(e);
    process.exitCode = 1;
  }
}

if (process.argv[1]?.endsWith("longform.ts")) void cli();
