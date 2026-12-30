/**
 * The reels runner's logic (jobs/reels.ts wires in the real Drive, Buffer and D1). The handoff
 * rules it follows:
 *  - Only today's (UK) READY row for the slot whose window is open (config/reels.json slots: morning
 *    on some days, evening every day), never a previous date or a late reel.
 *  - Each slot's pickup window (evening 19:30–20:25, morning 04:05–06:05 UK): the run that can't be followed by another tick before the
 *    cutoff waits for the cutoff, checks once more, and records SKIPPED if there is still nothing.
 *  - dry-run: no Buffer calls at all. draft: one saveToDraft post of the approved reel, no dueAt,
 *    at most one per channel. live: scheduled for the slot time with automatic publishing, or
 *    NEEDS_REVIEW if Buffer can't publish it automatically.
 *  - Journal row (IN_FLIGHT) before the create call; post ID and outcome persisted right after;
 *    an unknown outcome (CHECK) is reconciled against Buffer's post list, never retried.
 */
import type { Db } from "@/lib/db/types";
import type { ReelBufferLike, ReelChannel, BufferPost } from "./buffer-video";
import { reelPostInput } from "./buffer-video";
import { postOutcome } from "@/lib/social/buffer";
import { slotForReport, slotNow, slotsOn, type ReelsConfig, type ReelSlot } from "./config";
import type { ReelFiles } from "./drive";
import { channelRows, getRow, insertRow, noneFolder, resolveSql, sha256, slotRows, updateRow, UNRESOLVED, type JournalKey, type JournalRow, type JournalStatus, type ReelsMode } from "./journal";
import { inspectMp4, type Mp4Info } from "./mp4";
import { captionTitle, isFixture, normText, selectReel, type LogRow, type Selection } from "./rows";
import { cutoffAt, dueAt, lastTickBeforeCutoff, ukDate } from "./time";

const MIN = 60_000;
/** Don't create a scheduled post this close to its publish time. */
export const MIN_SCHEDULE_AHEAD_MS = 5 * MIN;
/** Check a scheduled reel's outcome this long after its slot. */
export const PUBLISH_CHECK_AFTER_MS = 15 * MIN;
/** A reel Buffer still hasn't sent this long after its slot is an ERROR (it didn't go out). */
export const NOT_SENT_AFTER_MS = 30 * MIN;

export interface ReelsDeps {
  db: Db;
  cfg: ReelsConfig;
  mode: ReelsMode;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  drive: { log(): Promise<LogRow[]>; reel(row: LogRow): Promise<ReelFiles> };
  /** Null in dry-run: dry-run never talks to Buffer. */
  buffer: ReelBufferLike | null;
  rebuild?: () => Promise<{ action: string; reason: string }>;
  report: (...lines: string[]) => void;
}

export interface ReelsResult {
  /** The run needs attention (red job): blocked log, CHECK, NEEDS_REVIEW, FAILED... */
  failed: boolean;
  /** What happened, for job_runs.meta. */
  outcome: string;
}

export type Checked = (Selection & { rows: LogRow[] }) | { kind: "ok"; row: LogRow; rows: LogRow[]; caption: string; mp4: Mp4Info; files: ReelFiles };

const errText = (e: unknown) => (e as Error)?.message ?? String(e);

/** The workbook read, the row picked, the folder's files downloaded and checked. */
export async function check(d: Pick<ReelsDeps, "drive">, want: Parameters<typeof selectReel>[1]): Promise<Checked> {
  let rows: LogRow[];
  try {
    rows = await d.drive.log();
  } catch (e) {
    return { kind: "blocked", reason: `could not read the log: ${errText(e)}`, rows: [] };
  }
  const sel = selectReel(rows, want);
  if (sel.kind !== "found") return { ...sel, rows };
  const row = sel.row;
  try {
    const files = await d.drive.reel(row);
    const mp4 = inspectMp4(files.video);
    const caption = normText(files.caption);
    if (caption !== normText(row.caption)) throw new Error(`${row.caption_file} differs from the workbook caption`);
    if (normText(files.link) !== row.repo_url) throw new Error(`${row.link_file} (${normText(files.link).slice(0, 100)}) differs from the workbook repo_url`);
    return { kind: "ok", row, rows, caption, mp4, files };
  } catch (e) {
    return { kind: "blocked", reason: `${row.folder}: ${errText(e)}`, folder: row.folder, rows };
  }
}

function reportLog(d: ReelsDeps, c: Checked) {
  if (!c.rows.length) return;
  d.report(`| row | folder | status | date_uk | slot | |`);
  d.report(`|---|---|---|---|---|---|`);
  for (const r of c.rows.slice(-30)) d.report(`| ${r.rowNumber} | ${r.folder} | ${r.status} | ${r.date_uk} | ${r.slot} | ${isFixture(r) ? "test fixture, ignored" : r.status === "READY" ? "ready" : ""} |`);
  d.report("");
}

function reportCheck(d: ReelsDeps, c: Checked, target: string) {
  if (c.kind === "ok") {
    d.report(`**${target}: ${c.row.folder}** is valid: video ${c.mp4.width}×${c.mp4.height} ${c.mp4.videoCodec}/${c.mp4.audioCodec}, ${c.mp4.durationSec ?? "?"} s, ${Math.round(c.files.video.length / 1024)} KB; caption and link match the workbook.`);
    d.report(`- Repo: ${c.row.repo_url} · keyword: ${c.row.comment_keyword || "(none)"}`);
    d.report(`- Caption starts: "${c.caption.slice(0, 140).replace(/\n/g, " ")}${c.caption.length > 140 ? "…" : ""}"`);
  } else if (c.kind === "none") d.report(`**${target}:** no READY row yet.`);
  else if (c.kind === "blocked") d.report(`**${target}: stopped.** ${c.reason}`);
}

async function persist(d: ReelsDeps, fn: () => Promise<void>) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 2) throw new Error(`journal write failed after the Buffer call (row left IN_FLIGHT; the next run reconciles): ${errText(e)}`);
      await d.sleep(2000);
    }
  }
}

function channelProblem(cfg: ReelsConfig, mode: ReelsMode, ch: ReelChannel | null): string | null {
  if (!ch) return `Buffer channel ${cfg.channel.id} was not found in any organization`;
  if (ch.service !== cfg.channel.service) return `Buffer channel ${ch.id} is ${ch.service}, not ${cfg.channel.service}`;
  if (ch.isDisconnected) return `Buffer channel ${ch.id} is disconnected`;
  if (ch.type === "profile") return `Buffer channel ${ch.id} is an Instagram personal profile: Buffer can only send a reminder, not publish automatically`;
  if (mode === "live" && ch.isQueuePaused) return `Buffer channel ${ch.id} has its queue paused`;
  return null;
}

/** Live: scheduled for the slot with automatic publishing. Draft: a draft, absent from the schedule. */
async function verifyCreated(d: ReelsDeps, ch: ReelChannel, id: string, slotAt: Date | null): Promise<{ status: JournalStatus; note: string }> {
  const buffer = d.buffer!;
  let p: BufferPost;
  try {
    p = await buffer.getPost(id);
  } catch (e) {
    return { status: "NEEDS_REVIEW", note: `created ${id} but could not read it back: ${errText(e)}` };
  }
  const seen = `status=${p.status} schedulingType=${p.schedulingType} dueAt=${p.dueAt}`;
  if (slotAt) {
    const ok = p.status === "scheduled" && p.schedulingType === "automatic" && !!p.dueAt && Date.parse(p.dueAt) === slotAt.getTime();
    return ok ? { status: "SCHEDULED", note: `scheduled for automatic publishing (${seen})` } : { status: "NEEDS_REVIEW", note: `not scheduled for automatic publishing as asked: ${seen}` };
  }
  if (p.status !== "draft") return { status: "NEEDS_REVIEW", note: `expected a draft: ${seen}` };
  try {
    const scheduled = await buffer.listPosts(ch.organizationId, ch.id, { status: ["scheduled", "sending"] });
    if (scheduled.some((x) => x.id === id)) return { status: "NEEDS_REVIEW", note: `draft ${id} also appears in the schedule` };
  } catch (e) {
    return { status: "NEEDS_REVIEW", note: `draft ${id} created; could not confirm it is absent from the schedule: ${errText(e)}` };
  }
  return { status: "DRAFTED", note: `draft verified, not in the schedule (${seen})` };
}

/** Exact matches for a journal row among the channel's posts (caption, asset where available, slot). */
export function matchingPosts(row: JournalRow, posts: readonly BufferPost[]): BufferPost[] {
  return posts.filter((p) => {
    if (p.text === null || sha256(normText(p.text)) !== row.captionSha256) return false;
    const known = p.assetIds.filter((x): x is string => !!x);
    if (row.assetId && known.length && !known.includes(row.assetId)) return false;
    if (row.mode === "live") return !!p.dueAt && !!row.slotAt && Date.parse(p.dueAt) === Date.parse(row.slotAt);
    return true;
  });
}

/** IN_FLIGHT/CHECK row: attach the one exact match from Buffer, or leave CHECK and ask Mir. */
async function reconcile(d: ReelsDeps, ch: ReelChannel, row: JournalRow): Promise<boolean> {
  const key: JournalKey = { folder: row.folder, channelId: row.channelId, mode: row.mode };
  const now = d.now();
  const filter =
    row.mode === "live" && row.slotAt
      ? { status: ["scheduled", "sending", "sent", "error"], dueAt: { start: new Date(Date.parse(row.slotAt) - MIN).toISOString(), end: new Date(Date.parse(row.slotAt) + MIN).toISOString() } }
      : { status: ["draft"], createdAt: { start: new Date(Date.parse(row.createdAt) - 10 * MIN).toISOString() } };
  let matches: BufferPost[];
  try {
    matches = matchingPosts(row, await d.buffer!.listPosts(ch.organizationId, ch.id, filter));
  } catch (e) {
    await updateRow(d.db, key, { status: "CHECK", note: `ask Mir: outcome unknown and Buffer's post list could not be read (${errText(e)})` }, now);
    d.report(`- ${row.folder} (${row.mode}): **CHECK**, could not list Buffer posts: ${errText(e)}`);
    return false;
  }
  if (matches.length === 1) {
    const p = matches[0];
    const status: JournalStatus =
      row.mode === "draft" ? (p.status === "draft" ? "DRAFTED" : "NEEDS_REVIEW") : p.status === "sent" ? "PUBLISHED" : p.status === "scheduled" && p.schedulingType === "automatic" ? "SCHEDULED" : "NEEDS_REVIEW";
    await updateRow(d.db, key, { status, bufferPostId: p.id, note: `reconciled with Buffer post ${p.id} (status=${p.status} schedulingType=${p.schedulingType})` }, now);
    d.report(`- ${row.folder} (${row.mode}): reconciled with Buffer post ${p.id} → **${status}**`);
    return status !== "NEEDS_REVIEW";
  }
  const how = row.mode === "live" ? resolveSql(key, "SCHEDULED", "<buffer post id>") : resolveSql(key, "DRAFTED", "<buffer post id>");
  const note = `ask Mir: ${matches.length} exact matches in Buffer, so the outcome can't be proved. Never re-run the create call. If the post exists: ${how}. If it doesn't: ${resolveSql(key, "FAILED")}`;
  await updateRow(d.db, key, { status: "CHECK", note }, now);
  d.report(`- ${row.folder} (${row.mode}): **CHECK** (${matches.length} matching posts in Buffer). ${note}`);
  return false;
}

/**
 * Settles live reels whose slot has passed: Buffer sent → PUBLISHED; Buffer error → ERROR with
 * Buffer's message; still scheduled 30 min after the slot (or still sending after 2 h) → ERROR.
 * Run by the reels workflow (incl. its post-slot check run) and by every carousel run, so a reel
 * that didn't go out shows up in the journal, /health and a red run instead of silently.
 * Returns how many reels ended in ERROR or couldn't be checked.
 */
export async function reelsPublicationCheck(
  db: Db,
  buffer: Pick<ReelBufferLike, "getPost">,
  channelId: string,
  now: Date,
  report: (...lines: string[]) => void,
): Promise<{ checked: number; problems: number }> {
  const rows = (await channelRows(db, channelId, "live", ["SCHEDULED"])).filter((r) => r.slotAt && Date.parse(r.slotAt) + PUBLISH_CHECK_AFTER_MS <= now.getTime() && r.bufferPostId);
  let problems = 0;
  for (const r of rows) {
    const key = { folder: r.folder, channelId: r.channelId, mode: r.mode };
    const late = now.getTime() - Date.parse(r.slotAt!);
    try {
      const o = postOutcome(await buffer.getPost(r.bufferPostId!));
      if (o.kind === "sent") {
        await updateRow(db, key, { status: "PUBLISHED", note: `Buffer reports it sent${o.link ? ` (${o.link})` : ""}` }, now);
        report(`- Reel ${r.folder}: **PUBLISHED**`);
      } else if (o.kind === "error") {
        problems++;
        await updateRow(db, key, { status: "ERROR", note: `Buffer reports a publishing error: ${o.message}`.slice(0, 1000) }, now);
        report(`- Reel ${r.folder}: **ERROR**, Buffer says: ${o.message}`);
      } else if ((o.status !== "sending" && late >= NOT_SENT_AFTER_MS) || late >= 2 * 60 * MIN) {
        problems++;
        await updateRow(db, key, { status: "ERROR", note: `Buffer had not sent it ${Math.round(late / MIN)} min after its slot (status=${o.status})` }, now);
        report(`- Reel ${r.folder}: **ERROR**, still ${o.status} ${Math.round(late / MIN)} min after its slot`);
      } else report(`- Reel ${r.folder}: Buffer status ${o.status}; checked again later`);
    } catch (e) {
      problems++;
      report(`- Reel ${r.folder}: could not check its outcome (${errText(e)})`);
    }
  }
  return { checked: rows.length, problems };
}

/** Upload, journal IN_FLIGHT, create, persist. Draft when slotAt is null. */
async function publish(d: ReelsDeps, c: Extract<Checked, { kind: "ok" }>, slotAt: Date | null, slot: ReelSlot | null = null): Promise<ReelsResult> {
  const { cfg, mode, db } = d;
  const row = c.row;
  const key: JournalKey = { folder: row.folder, channelId: cfg.channel.id, mode };
  const existing = await getRow(db, key);
  if (existing) {
    d.report(`${row.folder} is already recorded (${existing.status}); nothing to do.`);
    return { failed: false, outcome: `already ${existing.status}` };
  }
  const base = {
    ...key,
    dateUk: row.date_uk,
    slot: row.slot,
    slotAt: slotAt?.toISOString() ?? null,
    repoUrl: row.repo_url,
    title: captionTitle(c.caption),
    commentKeyword: row.comment_keyword || null,
    captionSha256: sha256(c.caption),
  };
  const buffer = d.buffer;
  if (!buffer) throw new Error(`${mode} mode needs BUFFER_API_KEY`);
  const ch = await buffer.findChannel(cfg.channel.id);
  const problem = channelProblem(cfg, mode, ch);
  if (problem) {
    await insertRow(db, { ...base, status: "NEEDS_REVIEW", note: problem }, d.now());
    d.report(`**NEEDS_REVIEW:** ${problem}. Nothing was created.`);
    return { failed: true, outcome: "NEEDS_REVIEW" };
  }
  let asset;
  try {
    asset = await buffer.waitReady(ch!.organizationId, await buffer.upload(ch!.organizationId, c.files.video, c.files.videoName));
  } catch (e) {
    // Nothing was posted. Retry at the next tick, unless this was the last chance for the slot.
    if (!slotAt || !slot || !lastTickBeforeCutoff(d.now(), slot)) throw e;
    await insertRow(db, { ...base, status: "SKIPPED", note: `video upload to Buffer failed at the last check: ${errText(e)}` }, d.now());
    d.report(`**SKIPPED:** the video upload to Buffer failed at the last check: ${errText(e)}`);
    return { failed: true, outcome: "SKIPPED (upload failed)" };
  }
  if (slotAt && slotAt.getTime() - d.now().getTime() < MIN_SCHEDULE_AHEAD_MS) {
    await insertRow(db, { ...base, status: "SKIPPED", assetId: asset.id, note: "the video was ready too close to the publish time; not scheduled" }, d.now());
    d.report("**SKIPPED:** too close to the publish time once the video was ready.");
    return { failed: true, outcome: "SKIPPED (late)" };
  }
  const owned = await insertRow(db, { ...base, status: "IN_FLIGHT", assetId: asset.id, thumbnailUrl: asset.thumbnail }, d.now());
  if (!owned) {
    d.report(`${row.folder} was claimed by another run; nothing to do.`);
    return { failed: false, outcome: "claimed elsewhere" };
  }
  const res = await buffer.createPost(reelPostInput({ channelId: cfg.channel.id, text: c.caption, assetId: asset.id, dueAt: slotAt ?? undefined }));
  if (res.kind === "created") {
    const v = await verifyCreated(d, ch!, res.id, slotAt);
    await persist(d, () => updateRow(db, key, { status: v.status, bufferPostId: res.id, note: v.note }, d.now()));
    d.report(`**${v.status}:** Buffer post ${res.id}. ${v.note}`);
    if (v.status === "SCHEDULED" && d.rebuild) {
      const r = await d.rebuild();
      d.report(`- Site rebuild for /latest: ${r.action} (${r.reason})`);
    }
    return { failed: v.status === "NEEDS_REVIEW", outcome: v.status };
  }
  if (res.kind === "rejected") {
    const status: JournalStatus = /schedul|notification|automatic|reminder|professional|business|creator/i.test(res.message) ? "NEEDS_REVIEW" : "FAILED";
    await persist(d, () => updateRow(db, key, { status, note: `Buffer refused the post: ${res.message}` }, d.now()));
    d.report(`**${status}:** Buffer refused the post: ${res.message}`);
    return { failed: true, outcome: status };
  }
  await persist(d, () => updateRow(db, key, { status: "CHECK", note: `outcome unknown: ${res.message}` }, d.now()));
  d.report(`Create call outcome unknown (${res.message}); checking Buffer's post list instead of retrying.`);
  const row2 = await getRow(db, key);
  const ok = row2 ? await reconcile(d, ch!, row2) : false;
  return { failed: !ok, outcome: ok ? "reconciled" : "CHECK" };
}

async function slotRun(d: ReelsDeps): Promise<ReelsResult> {
  const { cfg, mode, db } = d;
  const now = d.now();
  const dateUk = ukDate(now);
  const slot = slotNow(cfg, now);

  if (!slot) {
    const next = slotForReport(cfg, now);
    const target = next ? `${dateUk} ${next.slot}` : dateUk;
    const c = await check(d, next ? { dateUk, slot: next.slot } : { dateUk, slot: "evening" });
    reportLog(d, c);
    reportCheck(d, c, target);
    const windows = slotsOn(cfg, dateUk).map((s) => `${s.slot} ${s.window.start}–${s.window.cutoff}`).join(", ");
    d.report("", `Outside today's pickup windows (${windows} UK): report only, nothing recorded.`);
    return { failed: c.kind === "blocked", outcome: `report only (${c.kind})` };
  }
  const target = `${dateUk} ${slot.slot}`;
  const want = { dateUk, slot: slot.slot };
  const done = await slotRows(db, dateUk, slot.slot, mode);
  if (done.length) {
    d.report(`${target} is already settled in ${mode} mode: ${done.map((r) => `${r.status} (${r.folder})`).join(", ")}.`);
    return { failed: false, outcome: `already ${done[0].status}` };
  }

  const cutoff = cutoffAt(dateUk, slot);
  let c = await check(d, want);
  if (c.kind === "ok" && now >= cutoff) {
    await insertRow(db, { folder: c.row.folder, channelId: cfg.channel.id, mode, dateUk, slot: slot.slot, status: "SKIPPED", note: `READY row found after the ${slot.window.cutoff} cutoff; late reels are never published` }, d.now());
    d.report(`**SKIPPED:** ${c.row.folder} was found after the ${slot.window.cutoff} cutoff.`);
    return { failed: false, outcome: "SKIPPED (after cutoff)" };
  }
  if (c.kind !== "ok") {
    if (now < cutoff && !lastTickBeforeCutoff(now, slot)) {
      reportCheck(d, c, target);
      d.report(`A later check before ${slot.window.cutoff} UK will try again.`);
      return { failed: c.kind === "blocked", outcome: c.kind };
    }
    if (now < cutoff) {
      d.report(`Last check before the cutoff: waiting until ${slot.window.cutoff} UK for one final look.`);
      await d.sleep(cutoff.getTime() - now.getTime());
      c = await check(d, want);
    }
    if (c.kind !== "ok") {
      const folder = c.kind === "blocked" && c.folder ? c.folder : noneFolder(dateUk, slot.slot);
      const note = c.kind === "blocked" ? `blocked at the cutoff: ${c.reason}` : `no READY row by the ${slot.window.cutoff} cutoff`;
      await insertRow(db, { folder, channelId: cfg.channel.id, mode, dateUk, slot: slot.slot, status: "SKIPPED", note }, d.now());
      reportLog(d, c);
      reportCheck(d, c, target);
      d.report(`**SKIPPED:** ${note}.`);
      return { failed: c.kind === "blocked", outcome: "SKIPPED" };
    }
  }

  reportCheck(d, c, target);
  const slotAt = dueAt(dateUk, slot);
  if (mode === "dry-run") {
    await insertRow(
      db,
      {
        folder: c.row.folder,
        channelId: cfg.channel.id,
        mode,
        dateUk,
        slot: slot.slot,
        slotAt: slotAt.toISOString(),
        status: "DRY_RUN",
        repoUrl: c.row.repo_url,
        title: captionTitle(c.caption),
        commentKeyword: c.row.comment_keyword || null,
        captionSha256: sha256(c.caption),
        note: `validated; live mode would schedule it for ${slotAt.toISOString()} (no Buffer calls in dry-run)`,
      },
      d.now(),
    );
    d.report(`**DRY_RUN:** live mode would schedule ${c.row.folder} for ${slot.time} UK (${slotAt.toISOString()}). No Buffer calls were made.`);
    return { failed: false, outcome: "DRY_RUN" };
  }
  return publish(d, c, slotAt, slot);
}

async function draftRun(d: ReelsDeps): Promise<ReelsResult> {
  const { cfg } = d;
  if (!cfg.draftFolder) {
    d.report("Draft mode needs `draftFolder` in config/reels.json: the one reel Mir approved for the draft test. Nothing was done.");
    return { failed: true, outcome: "no draftFolder" };
  }
  const drafts = await channelRows(d.db, cfg.channel.id, "draft", ["IN_FLIGHT", "CHECK", "DRAFTED", "NEEDS_REVIEW", "FAILED", "SKIPPED"]);
  if (drafts.length) {
    d.report(`The one draft test is already done for this channel: ${drafts.map((r) => `${r.folder} ${r.status}${r.bufferPostId ? ` (Buffer post ${r.bufferPostId})` : ""}`).join(", ")}. No more drafts.`);
    return { failed: false, outcome: `draft already ${drafts[0].status}` };
  }
  const c = await check(d, { folder: cfg.draftFolder });
  reportCheck(d, c, `Draft ${cfg.draftFolder}`);
  if (c.kind !== "ok") return { failed: true, outcome: `draft ${c.kind}` };
  return publish(d, c, null);
}

export async function runReels(d: ReelsDeps): Promise<ReelsResult> {
  d.report(`### Reels (${d.mode})`, "");
  if (d.mode !== "dry-run") {
    if (!d.buffer) throw new Error(`${d.mode} mode needs BUFFER_API_KEY`);
    const open = await channelRows(d.db, d.cfg.channel.id, d.mode, UNRESOLVED);
    if (open.length) {
      const ch = await d.buffer.findChannel(d.cfg.channel.id);
      if (!ch) {
        d.report(`Unresolved journal rows, and Buffer channel ${d.cfg.channel.id} was not found: stopping.`);
        return { failed: true, outcome: "CHECK" };
      }
      let resolved = true;
      for (const r of open) if (!(await reconcile(d, ch, r))) resolved = false;
      if (!resolved) {
        d.report("", "**This channel is stopped** until Mir resolves the CHECK rows above.");
        return { failed: true, outcome: "CHECK" };
      }
    }
    if (d.mode === "live") {
      const pc = await reelsPublicationCheck(d.db, d.buffer, d.cfg.channel.id, d.now(), d.report);
      if (pc.problems) {
        const r = await slotRun(d);
        return { failed: true, outcome: `${r.outcome}; ${pc.problems} earlier reel(s) not published` };
      }
    }
  }
  return d.mode === "draft" ? draftRun(d) : slotRun(d);
}
