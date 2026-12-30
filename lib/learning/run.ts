/**
 * The nightly learning run (jobs/learn.ts): collect -> score -> learn -> sheets -> report.
 * Each part stands alone: one that fails becomes a problem in the report (and an alert on /health),
 * and the rest still runs. It only writes learn_* tables and the insights, brief and schedule sheets.
 * dry run: everything is read and computed, nothing is written.
 */
import type { Db } from "@/lib/db/types";
import { redact } from "@/lib/reels/redact";
import { ukDate } from "@/lib/reels/time";
import type { BufferClient } from "@/lib/social/buffer";
import { THEMES, TRENDING } from "@/lib/social/themes";
import { buildBrief, ideaThemes, type BriefRow, type TopicIdea } from "./brief";
import type { LearningConfig } from "./config";
import { sentPosts, toLearnPost } from "./features";
import { insightRows, type InsightRow } from "./insights";
import { LEARN_DAYS, nextWeights, platformStats, units, weightChanges, type WeightRow } from "./learn";
import { updateLog, type SheetResult } from "./log-sheets";
import { SCHEDULE_DAYS, scheduleBriefLine, scheduleRows, type ScheduleRow } from "./schedule";
import type { ReelsConfig } from "@/lib/reels/config";
import type { SocialConfig } from "@/lib/social/config";
import { postsBetween } from "@/lib/social/store";
import { writeLog, type LogFile } from "./log-write";
import { COLLECT_DAYS, fetchMetrics } from "./metrics";
import { scoreAll } from "./score";
import { dropBackup, loadPosts, pruneBackups, saveBackup, saveCollected, saveReport, saveScores, saveWeights, weightHistory, type ReportStatus } from "./store";
import { PLATFORMS, type LearnPost, type Platform } from "./types";
import { visitsAround, type VisitsAround } from "./visits";

const DAY = 86_400_000;

export interface LearnDeps {
  db: Db;
  cfg: LearningConfig;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  dryRun: boolean;
  /** Null: no Buffer key. */
  buffer: Pick<BufferClient, "gql" | "channels"> | null;
  /** Buffer channel ids. */
  channels: Partial<Record<Platform, string>>;
  /** Null: no Drive access configured. */
  log: LogFile | null;
  /** Null: no analytics token. */
  visits: ((now: Date) => Promise<Map<number, number>>) | null;
  /** 3-5 safe reel topics, looking in these themes in this order. */
  ideas: (themes: string[]) => Promise<TopicIdea[]>;
  /** The Competitors text of the day (written by jobs/competitors.ts), or null. */
  competitors?: (day: string) => Promise<string | null>;
  /** Carousel and reel schedules for the schedule sheet; without them that sheet isn't written. */
  plan?: { social: Pick<SocialConfig, "daily" | "dailyDays" | "weekly">; reels: Pick<ReelsConfig, "slots"> };
}

export interface ThemeScore {
  theme: string;
  score: number;
  posts: number;
}

/** What /health may show: names, relative scores and statuses. No captions, text or raw numbers. */
export interface PublicReport {
  day: string;
  learning: "on" | "off";
  /** Learned weights are steering (enough posts to compare). */
  steering: boolean;
  coverage: Partial<Record<Platform, { posts: number; withMetrics: number; scored: number }>>;
  themes: Partial<Record<Platform, { top: ThemeScore[]; bottom: ThemeScore[] }>>;
  weightsChanged: { what: string; from: number; to: number; why: string }[];
  insightsSheet: string;
  briefSheet: string;
  scheduleSheet: string;
  visits: string;
  /** Each one is an alert on /health. */
  problems: string[];
}

export interface LearnResult {
  status: ReportStatus;
  report: PublicReport;
}

const themeScores = (posts: readonly LearnPost[], p: Platform, now: Date) => {
  const all = platformStats(posts, p, now, "theme").map((g) => ({ theme: g.key, score: g.average, posts: g.samples }));
  return { top: all.slice(0, 3), bottom: all.slice(3).slice(-3).reverse() };
};

export async function runLearning(d: LearnDeps): Promise<LearnResult> {
  const now = d.now();
  const day = ukDate(now);
  const problems: string[] = [];
  const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      problems.push(redact(`${what}: ${(e as Error)?.message ?? e}`).slice(0, 300));
      return null;
    }
  };
  const r: PublicReport = { day, learning: d.cfg.learning, steering: false, coverage: {}, themes: {}, weightsChanged: [], insightsSheet: "not written", briefSheet: "not written", scheduleSheet: "not written", visits: "off (no CF_ANALYTICS_TOKEN)", problems };

  // 1-2. Collect the metrics and tag every post.
  const fresh =
    (await attempt("collecting metrics", async () => {
      if (!d.buffer) throw new Error("BUFFER_API_KEY is not set");
      if (!d.channels.instagram) throw new Error("config/social.json has no instagram channel");
      const sent = (await sentPosts(d.db, now, d.channels.instagram)).filter((p) => now.getTime() - Date.parse(p.slotAt) <= COLLECT_DAYS[p.platform] * DAY);
      const { posts: found, problems: p } = await fetchMetrics(d.buffer, d.channels, now);
      problems.push(...p.map((x) => redact(x).slice(0, 300)));
      const out = sent.map((s) => toLearnPost(s, found.get(s.bufferId), now));
      for (const platform of PLATFORMS) {
        // Buffer can be a day behind, so only posts older than two days must have numbers.
        const due = out.filter((x) => x.platform === platform && x.type !== "story" && now.getTime() - Date.parse(x.sentAt) > 2 * DAY);
        if (due.length && !due.some((x) => x.metrics) && !p.some((x) => x.startsWith(platform))) problems.push(`${platform} metrics missing: Buffer has none for any of ${due.length} posts`);
      }
      if (!d.dryRun) await saveCollected(d.db, out, day, now);
      return out;
    })) ?? [];

  // Stored history plus today's numbers.
  const stored = (await attempt("reading stored posts", () => loadPosts(d.db, now, LEARN_DAYS + 30))) ?? [];
  const by = new Map(stored.map((p) => [p.bufferId, p]));
  for (const f of fresh) {
    const old = by.get(f.bufferId);
    by.set(f.bufferId, { ...f, metrics: f.metrics ?? old?.metrics ?? null, metricsUpdatedAt: f.metrics ? f.metricsUpdatedAt : (old?.metricsUpdatedAt ?? null), score: old?.score ?? null });
  }

  // 3. Score.
  const before = [...by.values()];
  const posts = scoreAll(before);
  if (!d.dryRun) await attempt("saving scores", () => saveScores(d.db, before, posts));
  for (const p of PLATFORMS) {
    const mine = posts.filter((x) => x.platform === p && now.getTime() - Date.parse(x.sentAt) <= COLLECT_DAYS[p] * DAY);
    if (!mine.length) continue;
    r.coverage[p] = { posts: mine.length, withMetrics: mine.filter((x) => x.metrics).length, scored: mine.filter((x) => x.score !== null).length };
    r.themes[p] = themeScores(posts, p, now);
  }

  // 4. Learn (off: the weights stay as they are).
  if (d.cfg.learning === "on")
    await attempt("learning weights", async () => {
      const history = await weightHistory(d.db, day);
      const rows: WeightRow[] = nextWeights({ units: units(posts, now), history, day, themes: THEMES.map((t) => t.id), trending: TRENDING });
      if (!d.dryRun) await saveWeights(d.db, rows);
      r.steering = rows.some((x) => x.dim === "theme" && Math.abs(x.weight - 1) > 0.02);
      r.weightsChanged = weightChanges(rows, history).map((c) => ({ what: `${c.dim} ${c.key}`, from: c.from, to: c.to, why: c.why }));
    });

  // Optional: /latest visits around each post.
  let visits: VisitsAround[] = [];
  if (d.visits) {
    const hours = await attempt("/latest visits", () => d.visits!(now));
    if (hours) visits = visitsAround(posts, hours, now);
    r.visits = hours ? `ok (${visits.length} posts compared)` : "unavailable";
  }

  // 6-7. The two sheets of the Excel log.
  const insights: InsightRow[] = insightRows(posts, now);
  const ideas = (await attempt("reel topics", () => d.ideas(ideaThemes(posts, now, THEMES.map((t) => t.id).filter((t) => t !== TRENDING))))) ?? [];
  // Its own step with its own /health section: a failure there is never a problem of this run.
  const competitors = (await d.competitors?.(day).catch(() => null)) ?? null;
  // 6b. The next 14 days: carousels (with the theme once generated) and the reels wanted.
  const plan = d.plan;
  const schedule: ScheduleRow[] | null = plan
    ? await attempt("schedule", async () => {
        const known = (await postsBetween(d.db, new Date(now.getTime() - DAY), new Date(now.getTime() + (SCHEDULE_DAYS + 1) * DAY))).map((p) => ({ id: p.id, theme: typeof p.meta.theme === "string" ? p.meta.theme : null }));
        return scheduleRows(now, plan.social, plan.reels, known);
      })
    : null;
  if (!plan) r.scheduleSheet = "not configured";
  const brief: BriefRow = buildBrief({ day, now, posts, ideas, competitors, schedule: schedule ? scheduleBriefLine(schedule) : null });
  await attempt("Excel log", async () => {
    if (!d.log) throw new Error("GDRIVE_SA_KEY, GDRIVE_REELS_FOLDER_ID and GDRIVE_REELS_LOG_FILE_ID must be set");
    const say = (s: SheetResult, done: string) => (s.status === "written" ? `${done} (${s.rows} rows)` : s.status);
    let last: ReturnType<typeof updateLog> | null = null;
    const build = (current: Buffer) => (last = updateLog(current, { insights, brief, schedule })).bytes;
    let done = "written";
    if (d.dryRun) {
      const v = await d.log.version();
      build(await d.log.download());
      done = "dry run: would be written";
      if (!v.canEdit) problems.push("Excel log: the service account can only read it. Share the file with it as Editor");
    } else {
      const w = await writeLog({ file: d.log, build, backup: (id, b) => saveBackup(d.db, id, b), dropBackup: (id) => dropBackup(d.db, id), now: d.now, sleep: d.sleep });
      if (w.warning) problems.push(`Excel log: ${w.warning}`);
      if (w.status === "gave up") {
        r.insightsSheet = r.briefSheet = r.scheduleSheet = "gave up";
        throw new Error(`it kept changing while we tried to write, gave up after ${w.tries} tries`);
      }
      await pruneBackups(d.db);
    }
    const l = last as ReturnType<typeof updateLog> | null;
    if (!l) return;
    r.insightsSheet = say(l.insights, done);
    r.briefSheet = say(l.brief, done);
    if (plan) r.scheduleSheet = say(l.schedule, done);
    for (const s of [l.insights, l.brief, l.schedule]) if (s.note) problems.push(redact(`Excel log: ${s.note}`).slice(0, 300));
  });

  // 8. Report.
  const status: ReportStatus = !problems.length ? "ok" : !fresh.length && !r.briefSheet.startsWith("written") ? "failed" : "partial";
  if (!d.dryRun) await saveReport(d.db, day, status, r, { brief, insights, visits }, now);
  return { status, report: r };
}

/** Run summary for the public Actions log: counts, theme names and statuses only. */
export function reportLines(x: LearnResult, dryRun: boolean): string[] {
  const r = x.report;
  const list = (t: ThemeScore[]) => t.map((s) => `${s.theme} ${s.score} (${s.posts} posts)`).join(", ") || "not enough posts yet";
  return [
    `### Learning ${r.day}${dryRun ? " (dry run: nothing written)" : ""}`,
    "",
    `Status **${x.status}**, learning ${r.learning}${r.learning === "on" ? (r.steering ? ", weights are steering" : ", not enough posts per theme yet: plain rotation") : ": plain rotation"}.`,
    "",
    ...PLATFORMS.flatMap((p) => {
      const c = r.coverage[p];
      return c ? [`- **${p}:** ${c.posts} posts, ${c.withMetrics} with metrics, ${c.scored} scored. Top: ${list(r.themes[p]!.top)}. Bottom: ${list(r.themes[p]!.bottom)}.`] : [`- **${p}:** no posts`];
    }),
    `- **Weights changed:** ${r.weightsChanged.map((w) => `${w.what} ${w.from} → ${w.to} (${w.why})`).join("; ") || "none"}`,
    `- **insights sheet:** ${r.insightsSheet}`,
    `- **brief sheet:** ${r.briefSheet}`,
    `- **schedule sheet:** ${r.scheduleSheet}`,
    `- **/latest visits:** ${r.visits}`,
    ...(r.problems.length ? ["", "**Problems**", "", ...r.problems.map((p) => `- ${p}`)] : []),
  ];
}
