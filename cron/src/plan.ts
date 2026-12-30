/**
 * Scheduling decisions for the gitrepos-cron Worker and the GitHub-cron backup gate.
 * Pure (no I/O, no imports) so it runs in the Worker, in Node's type stripping
 * (`node cron/src/gate.ts` in Actions) and in vitest.
 *
 * Each workflow has fixed UTC "slots". A slot is due until a run of that workflow has been
 * created at or after the slot start (any event, any outcome except cancelled), so a missed
 * Worker tick catches up on the next one and a backup GitHub cron run fills the same slot.
 */

export type Workflow = "hourly.yml" | "metadata.yml" | "daily.yml" | "social.yml";

/** Workflows sharing the `data-branch` concurrency group (one running + one pending at most). */
export const DATA_WORKFLOWS: readonly Workflow[] = ["daily.yml", "metadata.yml", "hourly.yml"];

/**
 * Highest priority first: daily and metadata run rarely, hourly gets the next free tick. The
 * carousel workflow (own `social` concurrency group) comes last, so it never delays the data.
 */
export const WORKFLOWS: readonly Workflow[] = [...DATA_WORKFLOWS, "social.yml"];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * Carousel post times, UK local (Europe/London, follows GMT/BST). Must match config/social.json
 * (a test checks). social.yml is dispatched 3 h and 1.5 h before each post.
 */
export const SOCIAL_POSTS = { daily: { weekdays: [1 /* Mon */, 3 /* Wed */], times: ["06:21"] }, weekly: { weekday: 5 /* Fri */, time: "10:41" } } as const;
/**
 * Minutes before each post that social.yml is dispatched: generate + push at 3 h, retry and
 * re-check at 1.5 h, and a check run 30 min after the post that reads it back from Buffer
 * (published or missed).
 */
export const SOCIAL_LEADS_MIN = [180, 90, -30] as const;

/** UK offset from UTC at an instant, in ms (0 in GMT, 3,600,000 in BST). */
function ukOffsetMs(d: Date): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
  return local - Math.floor(d.getTime() / MIN) * MIN;
}

/** UK local wall time -> UTC instant. */
export function ukWallToUtc(y: number, m: number, d: number, hh: number, mm: number): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const first = guess - ukOffsetMs(new Date(guess));
  return new Date(guess - ukOffsetMs(new Date(first)));
}

export interface SocialSlot {
  /** Same id as social_posts.id: daily-2026-12-14-0621 | weekly-2026-12-18 */
  id: string;
  at: Date;
}

/** Carousel post slots on the UK days from `back` days before `now` to `ahead` days after (sorted). */
export function socialSlots(now: Date, back = 1, ahead = 1): SocialSlot[] {
  const ukToday = new Date(now.getTime() + ukOffsetMs(now));
  const out: SocialSlot[] = [];
  for (let k = -back; k <= ahead; k++) {
    const day = new Date(Date.UTC(ukToday.getUTCFullYear(), ukToday.getUTCMonth(), ukToday.getUTCDate() + k));
    const ymd = day.toISOString().slice(0, 10);
    const daily = (SOCIAL_POSTS.daily.weekdays as readonly number[]).includes(day.getUTCDay()) ? SOCIAL_POSTS.daily.times : [];
    const times: { t: string; id: string }[] = daily.map((t) => ({ t, id: `daily-${ymd}-${t.replace(":", "")}` }));
    if (day.getUTCDay() === SOCIAL_POSTS.weekly.weekday) times.push({ t: SOCIAL_POSTS.weekly.time, id: `weekly-${ymd}` });
    for (const { t, id } of times) {
      const [hh, mm] = t.split(":").map(Number);
      out.push({ id, at: ukWallToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm) });
    }
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * A carousel pushed by `social.yml` mode post-now has its own Buffer dueAt (meta.postNow.dueAt, also
 * in slot_at) instead of its slot time. Null for a normal slot.
 */
export function postNowDueAt(meta: string | null | undefined): Date | null {
  try {
    const d = (JSON.parse(meta ?? "{}") as { postNow?: { dueAt?: unknown } }).postNow?.dueAt;
    const t = typeof d === "string" ? Date.parse(d) : NaN;
    return Number.isFinite(t) ? new Date(t) : null;
  } catch {
    return null;
  }
}

/**
 * Extra social.yml check runs for post-now carousels Buffer hasn't confirmed yet: 30 min after
 * their own dueAt (the normal check run is 30 min after the fixed slot time).
 */
export function postNowCheckTimes(rows: readonly SocialPostRow[]): Date[] {
  const after = -SOCIAL_LEADS_MIN[SOCIAL_LEADS_MIN.length - 1] * MIN;
  const out: Date[] = [];
  for (const r of rows) {
    const due = r.status === "pushed" ? postNowDueAt(r.meta) : null;
    if (due) out.push(new Date(due.getTime() + after));
  }
  return out;
}

/**
 * Dispatch instants for social.yml on the UK days around `now` (sorted). Looks 4 days back: with
 * carousels on Mon, Wed and Fri only, the previous one can be 3 days ago (Fri -> Mon).
 */
export function socialDispatchTimes(now: Date): Date[] {
  const out: number[] = [];
  for (const s of socialSlots(now, 4, 1)) for (const lead of SOCIAL_LEADS_MIN) out.push(s.at.getTime() - lead * MIN);
  return out.sort((a, b) => a - b).map((t) => new Date(t));
}

/**
 * Reels (config/reels.json; a test keeps these in step): one reel per slot on its UK weekdays
 * (getUTCDay numbers of the UK date). reels.yml is dispatched every tick in the slot's pickup window,
 * UK local time, until the slot is settled in the journal. It has its own concurrency group and is
 * dispatched alongside plan()'s choice, so the data workflows never take its ticks.
 */
export const REELS = {
  workflow: "reels.yml",
  slots: [
    { slot: "morning", days: [2, 4, 6, 0], time: "06:21", readyBy: "04:00", window: { start: "04:05", cutoff: "06:05" } },
    { slot: "evening", days: [0, 1, 2, 3, 4, 5, 6], time: "20:42", readyBy: "20:25", window: { start: "19:30", cutoff: "20:25" } },
  ],
} as const;

export type ReelSlotSpec = (typeof REELS.slots)[number];

/** UK local date (YYYY-MM-DD) and minutes since midnight at `now`. */
export function ukClock(now: Date): { date: string; minutes: number } {
  const local = new Date(now.getTime() + ukOffsetMs(now));
  return { date: local.toISOString().slice(0, 10), minutes: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

const hmMinutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** Reel slots that run on a UK date, in time order. */
export const reelSlotsOn = (dateUk: string): ReelSlotSpec[] => REELS.slots.filter((s) => (s.days as readonly number[]).includes(new Date(`${dateUk}T12:00:00Z`).getUTCDay()));

/** UTC instant of a UK wall time on a UK date. */
const ukAtMs = (dateUk: string, hm: string) => {
  const [y, m, d] = dateUk.split("-").map(Number);
  return ukWallToUtc(y, m, d, Number(hm.slice(0, 2)), Number(hm.slice(3, 5))).getTime();
};

/** Publish instant (ISO) of a slot on a UK date: channel_posts.slot_at of its reel. */
export const reelSlotAt = (dateUk: string, s: ReelSlotSpec) => new Date(ukAtMs(dateUk, s.time)).toISOString();

/** Today's slot whose pickup window [start, cutoff) is open, or null. */
export function reelSlotNow(now: Date): ReelSlotSpec | null {
  const { date, minutes } = ukClock(now);
  return reelSlotsOn(date).find((s) => minutes >= hmMinutes(s.window.start) && minutes < hmMinutes(s.window.cutoff)) ?? null;
}

/** Minutes after the publish time that reels.yml is dispatched once more to read the reel back. */
export const REELS_CHECK_AFTER_MIN = 30;

/** Today's slot whose read-back window (30-60 min after its publish time) is open, or null. */
export function reelCheckSlotNow(now: Date): ReelSlotSpec | null {
  const { date, minutes } = ukClock(now);
  return reelSlotsOn(date).find((s) => minutes >= hmMinutes(s.time) + REELS_CHECK_AFTER_MIN && minutes < hmMinutes(s.time) + REELS_CHECK_AFTER_MIN + 30) ?? null;
}

/** `settled`: the open slot (reelSlotNow) is already settled in the journal. */
export function reelsDecision(now: Date, runs: readonly RunInfo[], settled: boolean): { dispatch: boolean; reason: string } {
  const slot = reelSlotNow(now);
  if (!slot) return { dispatch: false, reason: "outside the reels pickup windows" };
  if (settled) return { dispatch: false, reason: `today's ${slot.slot} reel slot is already settled` };
  const busy = runs.find((r) => r.workflow === REELS.workflow && isActive(r));
  if (busy) return { dispatch: false, reason: `reels run ${busy.id} is already ${busy.status}` };
  return { dispatch: true, reason: `${slot.slot} reels pickup window ${slot.window.start}–${slot.window.cutoff} UK` };
}

/**
 * After a live reel's publish time: dispatch reels.yml once (outside the pickup window it only
 * reports, after settling the reel against Buffer: PUBLISHED or ERROR). `scheduled`: the checked
 * slot's (reelCheckSlotNow) live journal row is still SCHEDULED.
 */
export function reelsCheckDecision(now: Date, runs: readonly RunInfo[], scheduled: boolean): { dispatch: boolean; reason: string } {
  const slot = reelCheckSlotNow(now);
  if (!slot) return { dispatch: false, reason: "not a reel check window" };
  if (!scheduled) return { dispatch: false, reason: `no scheduled ${slot.slot} reel to check` };
  const from = hmMinutes(slot.time) + REELS_CHECK_AFTER_MIN;
  const since = now.getTime() - (ukClock(now).minutes - from) * MIN - 60_000;
  const ran = runs.find((r) => r.workflow === REELS.workflow && Date.parse(r.createdAt) >= since);
  if (ran) return { dispatch: false, reason: `reels run ${ran.id} already checked it` };
  return { dispatch: true, reason: `${slot.slot} reel check ${REELS_CHECK_AFTER_MIN} min after the ${slot.time} UK publish time` };
}

/**
 * Launch posts and the promo Story (extras.yml, own concurrency group, dispatched alongside plan()'s
 * choice like reels): once an hour 08:00–20:00 UK, plus one run 30 min after each live post to read
 * it back from Buffer.
 */
export const EXTRAS = { workflow: "extras.yml", fromHour: 8, toHour: 20, checkAfterMin: 30, storyTime: "12:00" } as const;

export interface ExtrasPostRow {
  id: string;
  slot_at: string;
  status: string;
  note: string | null;
  link: string | null;
  updated_at: string;
}

export function extrasDecision(now: Date, runs: readonly RunInfo[], live: readonly ExtrasPostRow[]): { dispatch: boolean; reason: string } {
  const t = now.getTime();
  const mine = runs.filter((r) => r.workflow === EXTRAS.workflow);
  const busy = mine.find(isActive);
  if (busy) return { dispatch: false, reason: `extras run ${busy.id} is already ${busy.status}` };
  const ranSince = (from: number) => mine.some((r) => r.conclusion !== "cancelled" && Date.parse(r.createdAt) >= from);
  for (const p of live) {
    const check = Date.parse(p.slot_at) + EXTRAS.checkAfterMin * MIN;
    if (["SCHEDULED", "CHECK", "IN_FLIGHT"].includes(p.status) && t >= check && t < check + HOUR && !ranSince(check)) return { dispatch: true, reason: `check ${p.id} ${EXTRAS.checkAfterMin} min after its time` };
  }
  const hour = Math.floor(ukClock(now).minutes / 60);
  if (hour < EXTRAS.fromHour || hour > EXTRAS.toHour) return { dispatch: false, reason: "outside the extras hours" };
  // The UK is a whole number of hours from UTC, so UTC hours start with UK hours.
  if (ranSince(Math.floor(t / HOUR) * HOUR)) return { dispatch: false, reason: "extras already ran this hour" };
  return { dispatch: true, reason: `hourly launch check and Story (${EXTRAS.fromHour}:00–${EXTRAS.toHour}:00 UK)` };
}

/**
 * Auto-learn loop (learn.yml, own concurrency group, dispatched alongside plan()'s choice like
 * reels): once from 02:00 UK, retried after an hour while there is no usable report for today, never
 * from 05:00 on, so it is out of the way before the 06:21 carousel's last check.
 */
export const LEARN = { workflow: "learn.yml", from: "02:00", until: "05:00", retryMin: 60, maxRuns: 3 } as const;

/** The newest learn_reports row. */
export interface LearnReportRow {
  day: string;
  status: string;
  public: string;
  updated_at: string;
}

const learnedToday = (now: Date, last: LearnReportRow | null) => !!last && last.day === ukClock(now).date && last.status !== "failed";

export function learnDecision(now: Date, runs: readonly RunInfo[], last: LearnReportRow | null): { dispatch: boolean; reason: string } {
  const { minutes } = ukClock(now);
  if (minutes < hmMinutes(LEARN.from) || minutes >= hmMinutes(LEARN.until)) return { dispatch: false, reason: "outside the learning hours" };
  if (learnedToday(now, last)) return { dispatch: false, reason: "today's learning report is there" };
  // The clocks change before 02:00 UK local time, so the window itself is always plain minutes.
  const since = now.getTime() - (minutes - hmMinutes(LEARN.from)) * MIN - MIN;
  const mine = runs.filter((r) => r.workflow === LEARN.workflow && r.conclusion !== "cancelled" && Date.parse(r.createdAt) >= since);
  const busy = runs.find((r) => r.workflow === LEARN.workflow && isActive(r));
  if (busy) return { dispatch: false, reason: `learn run ${busy.id} is already ${busy.status}` };
  if (mine.length >= LEARN.maxRuns) return { dispatch: false, reason: `learn already ran ${mine.length} times tonight` };
  if (mine.some((r) => now.getTime() - Date.parse(r.createdAt) < LEARN.retryMin * MIN)) return { dispatch: false, reason: `learn ran less than ${LEARN.retryMin} min ago` };
  return { dispatch: true, reason: mine.length ? "learning retry (no report yet)" : `daily learning run (${LEARN.from} UK)` };
}

// ---------------------------------------------------------------------------
// Alerts (/health): a post that didn't go out must show up, not stay silent
// ---------------------------------------------------------------------------

/** A carousel or reel not confirmed sent this long after its slot is an alert. */
export const ALERT_AFTER_MS = 60 * MIN;
const ALERT_WINDOW_MS = 48 * HOUR;

export interface Alert {
  kind: "social" | "reels" | "buffer" | "extras" | "channels" | "learning" | "competitors" | "longform";
  message: string;
  /** When the problem became an alert (ms): tick() logs it to dispatch_log on the first tick after. */
  since: number | null;
}

export interface SocialPostRow {
  id: string;
  slot_at: string;
  status: string;
  error: string | null;
  buffer_ids?: string | null;
  meta?: string | null;
}

export interface SocialHealth {
  ok: boolean;
  slots: { id: string; at: string; status: string; error: string | null; links: string[] }[];
  alerts: Alert[];
}

const links = (meta: string | null | undefined): string[] => {
  try {
    return Object.values((JSON.parse(meta ?? "{}") as { links?: Record<string, string | null> }).links ?? {}).filter((x): x is string => !!x);
  } catch {
    return [];
  }
};

/**
 * Carousel slots of the last 48 h (+ the next one): each must be `published` (Buffer confirmed it
 * sent) within an hour of its slot. Missing rows (the workflow never ran), failed, missed, still
 * pushed (unconfirmed) or skipped for lack of safe repos are alerts; a skip-post skip is not.
 */
export function socialHealth(now: Date, rows: readonly SocialPostRow[]): SocialHealth {
  const t = now.getTime();
  const byId = new Map(rows.map((r) => [r.id, r]));
  // A post-now carousel counts from its own Buffer dueAt, not the slot time it missed.
  // Three carousels a week: look far enough ahead to show the next one (Wed -> Fri, Fri -> Mon).
  const slots = socialSlots(now, 3, 3)
    .map((s) => ({ ...s, at: postNowDueAt(byId.get(s.id)?.meta) ?? s.at }))
    .filter((s) => s.at.getTime() >= t - ALERT_WINDOW_MS)
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const next = slots.find((s) => s.at.getTime() > t);
  const shown = [...slots.filter((s) => s.at.getTime() <= t).slice(-4), ...(next ? [next] : [])];
  const alerts: Alert[] = [];
  for (const s of slots) {
    const due = s.at.getTime() + ALERT_AFTER_MS;
    if (due > t) continue;
    const r = byId.get(s.id);
    const when = s.at.toISOString().slice(0, 16) + "Z";
    if (!r) alerts.push({ kind: "social", message: `carousel ${s.id} (${when}): no post was generated (did social.yml run?)`, since: due });
    else if (r.status === "published") continue;
    else if (r.status === "skipped" && (r.error ?? "").startsWith("skip-post:")) continue;
    else {
      const what = r.status === "pushed" ? "pushed but not confirmed sent by Buffer" : r.status;
      alerts.push({ kind: "social", message: `carousel ${s.id} (${when}): ${what}${r.error ? `: ${r.error.slice(0, 200)}` : ""}`, since: due });
    }
  }
  return {
    ok: alerts.length === 0,
    slots: shown.map((s) => {
      const r = byId.get(s.id);
      return { id: s.id, at: s.at.toISOString(), status: r?.status ?? (s.at.getTime() > t ? "upcoming" : "none"), error: r?.error?.slice(0, 200) ?? null, links: links(r?.meta) };
    }),
    alerts,
  };
}

export interface ReelRow {
  folder: string;
  date_uk: string;
  slot: string;
  slot_at: string | null;
  status: string;
  note: string | null;
}

const REEL_BAD = ["ERROR", "NEEDS_REVIEW", "CHECK", "FAILED", "IN_FLIGHT", "SKIPPED"];

/**
 * Live reels of the last 48 h: anything but PUBLISHED is an alert once its slot is an hour past
 * (SCHEDULED then means Buffer hasn't confirmed it sent), and so is no journal row at all for a
 * slot's latest run whose pickup cutoff has passed (the reels workflow never recorded anything).
 */
export function reelsAlerts(now: Date, rows: readonly ReelRow[], live: boolean, started: Partial<Record<string, number | null>> = { evening: 0 }): Alert[] {
  if (!live) return [];
  const t = now.getTime();
  const alerts: Alert[] = [];
  const recent = rows.filter((r) => Date.parse(r.slot_at ?? `${r.date_uk}T12:00:00Z`) >= t - ALERT_WINDOW_MS);
  for (const r of recent) {
    const slot = r.slot_at ? Date.parse(r.slot_at) : null;
    const label = `reel ${r.folder} (${r.date_uk} ${r.slot})`;
    if (REEL_BAD.includes(r.status)) alerts.push({ kind: "reels", message: `${label}: ${r.status}${r.note ? `: ${r.note.slice(0, 200)}` : ""}`, since: slot !== null ? slot + ALERT_AFTER_MS : null });
    else if (r.status === "SCHEDULED" && slot !== null && slot + ALERT_AFTER_MS <= t)
      alerts.push({ kind: "reels", message: `${label}: scheduled but not confirmed sent by Buffer ${Math.round((t - slot) / MIN)} min after its slot`, since: slot + ALERT_AFTER_MS });
  }
  // Each slot's latest run (today or yesterday) whose cutoff (+15 min for the last run) has passed
  // must have a row, once the Worker has dispatched reels.yml for that slot (`started`: first
  // dispatch per slot, ms), so a new slot isn't missing before its first window.
  for (const s of REELS.slots) {
    const first = started[s.slot];
    if (first === undefined || first === null) continue;
    for (const day of [ukClock(now).date, ukClock(new Date(t - DAY)).date]) {
      if (!reelSlotsOn(day).includes(s)) continue;
      const cut = ukAtMs(day, s.window.cutoff) + 15 * MIN;
      if (cut > t) continue;
      if (first <= cut && !rows.some((r) => r.date_uk === day && r.slot === s.slot))
        alerts.push({ kind: "reels", message: `reel ${day} ${s.slot}: nothing recorded by the ${s.window.cutoff} UK cutoff (did reels.yml run?)`, since: cut });
      break;
    }
  }
  return alerts;
}

const EXTRAS_BAD = ["ERROR", "CHECK", "NEEDS_REVIEW"];

export interface LaunchCheckRow {
  at: string;
  status: string;
  result: string | null;
  sources: Record<string, number | string>;
}

/**
 * Live launch posts and Stories of the last 48 h that went wrong or aren't confirmed sent an hour
 * after their time, a day without its Story once Stories are running, and launch checks that have
 * stopped. Dry-run never alerts.
 */
export function extrasAlerts(
  now: Date,
  o: { launches: readonly ExtrasPostRow[]; stories: readonly ExtrasPostRow[]; lastCheck: LaunchCheckRow | null; launchesLive: boolean; storyLive: boolean },
): Alert[] {
  const t = now.getTime();
  const alerts: Alert[] = [];
  const posts = (what: string, rows: readonly ExtrasPostRow[]) => {
    for (const r of rows) {
      const slot = Date.parse(r.slot_at);
      if (slot < t - ALERT_WINDOW_MS) continue;
      const note = r.note ? `: ${r.note.slice(0, 200)}` : "";
      if (EXTRAS_BAD.includes(r.status)) alerts.push({ kind: "extras", message: `${what} ${r.id}: ${r.status}${note}`, since: Date.parse(r.updated_at) });
      // A failure before the slot is retried by the next hourly run.
      else if (["FAILED", "PREPARING"].includes(r.status) && slot <= t) alerts.push({ kind: "extras", message: `${what} ${r.id}: did not go out${note}`, since: slot });
      else if (["SCHEDULED", "IN_FLIGHT"].includes(r.status) && slot + ALERT_AFTER_MS <= t) alerts.push({ kind: "extras", message: `${what} ${r.id}: not confirmed sent by Buffer`, since: slot + ALERT_AFTER_MS });
    }
  };
  if (o.launchesLive) posts("launch post", o.launches);
  if (o.storyLive) {
    posts("promo Story", o.stories);
    const { date } = ukClock(now);
    const [y, m, d] = date.split("-").map(Number);
    const slot = ukWallToUtc(y, m, d, hmMinutes(EXTRAS.storyTime) / 60, 0).getTime();
    const ids = o.stories.map((s) => s.id);
    // Only once a live Story has existed: switching to live in the afternoon isn't a miss.
    if (t >= slot && ids.length && !ids.includes(`story-${date}`)) alerts.push({ kind: "extras", message: `promo Story ${date}: nothing was prepared (did extras.yml run?)`, since: slot });
  }
  const hour = ukClock(now).minutes / 60;
  if (o.launchesLive && hour >= EXTRAS.fromHour + 3 && hour <= EXTRAS.toHour + 1) {
    const last = o.lastCheck ? Date.parse(o.lastCheck.at) : 0;
    if (t - last > 3 * HOUR) alerts.push({ kind: "extras", message: `launch check: ${last ? `last ran ${o.lastCheck!.at}` : "never ran"}`, since: last ? last + 3 * HOUR : null });
    else if (o.lastCheck!.status === "failed") alerts.push({ kind: "extras", message: `launch check failed${o.lastCheck!.result ? `: ${o.lastCheck!.result.slice(0, 200)}` : ""}`, since: last });
  }
  return alerts;
}

// ---------------------------------------------------------------------------
// TikTok and YouTube (channel_posts, config/channels.json)
// ---------------------------------------------------------------------------

export type ChannelName = "tiktok" | "youtube";
export const CHANNEL_NAMES: readonly ChannelName[] = ["tiktok", "youtube"];
/** What each channel gets. */
const CHANNEL_KINDS: Record<ChannelName, readonly string[]> = { tiktok: ["daily", "weekly", "launch", "reel"], youtube: ["reel"] };
/** Same as MAX_ATTEMPTS / STALE_MS in lib/extras/store.ts (a test checks). */
export const CHANNEL_MAX_ATTEMPTS = 5;
export const CHANNEL_STALE_MS = 30 * MIN;

export interface ChannelPostRow extends ExtrasPostRow {
  post_id: string;
  channel: ChannelName;
  kind: string;
  date_uk: string;
  attempts: number;
}

/** An Instagram post that went into Buffer, so each live channel should have it too. */
export interface ChannelSource {
  post_id: string;
  kind: string;
  slot_at: string;
}

/**
 * Whether a live channel still has to get the reel of the slot published at `slotAt` (ISO), so
 * reels.yml keeps being dispatched in the pickup window: no row yet, or a try that failed before
 * anything was created.
 */
export function reelChannelsPending(now: Date, rows: readonly ChannelPostRow[], live: readonly ChannelName[], slotAt: string): boolean {
  return live.some((n) => {
    const r = rows.find((x) => x.channel === n && x.kind === "reel" && Date.parse(x.slot_at) === Date.parse(slotAt));
    if (!r) return true;
    if (r.attempts >= CHANNEL_MAX_ATTEMPTS) return false;
    return r.status === "FAILED" || (r.status === "PREPARING" && now.getTime() - Date.parse(r.updated_at) > CHANNEL_STALE_MS);
  });
}

/**
 * TikTok and YouTube posts of the last 48 h that failed, were flagged, hit a posting limit or aren't
 * confirmed sent an hour after their slot, and Instagram posts that never got a row on a live channel
 * (only from the channel's first row on, so switching to live isn't a miss). Posts already sent to
 * Buffer are followed up even if the channel is back in draft.
 */
export function channelAlerts(now: Date, rows: readonly ChannelPostRow[], live: readonly ChannelName[], sources: readonly ChannelSource[]): Alert[] {
  const t = now.getTime();
  const alerts: Alert[] = [];
  const add = (message: string, since: number) => alerts.push({ kind: "channels", message, since });
  for (const r of rows) {
    const slot = Date.parse(r.slot_at);
    if (slot < t - ALERT_WINDOW_MS) continue;
    const label = `${r.channel} ${r.post_id}`;
    const note = r.note ? `: ${r.note.slice(0, 200)}` : "";
    if (["ERROR", "CHECK", "NEEDS_REVIEW"].includes(r.status)) add(`${label}: ${r.status}${note}`, Date.parse(r.updated_at));
    // Taken back on purpose (skip-post, hidden repo) is fine; a posting limit isn't.
    else if (r.status === "SKIPPED" && !(r.note ?? "").startsWith("removed:")) add(`${label}: not posted${note}`, Date.parse(r.updated_at));
    else if (["FAILED", "PREPARING"].includes(r.status) && slot <= t) add(`${label}: did not go out${note}`, slot);
    else if (["SCHEDULED", "IN_FLIGHT"].includes(r.status) && slot + ALERT_AFTER_MS <= t) add(`${label}: not confirmed sent by Buffer`, slot + ALERT_AFTER_MS);
  }
  for (const n of live) {
    const mine = rows.filter((r) => r.channel === n);
    const first = Math.min(...mine.map((r) => Date.parse(r.slot_at)));
    for (const s of sources) {
      const slot = Date.parse(s.slot_at);
      if (!CHANNEL_KINDS[n].includes(s.kind) || slot > t || slot < Math.max(first, t - ALERT_WINDOW_MS)) continue;
      if (!mine.some((r) => r.post_id === s.post_id)) add(`${n} ${s.post_id}: was never sent (the Instagram post was)`, slot);
    }
  }
  return alerts;
}

/** Alerts that became due in the 10 minutes up to `now` (one dispatch_log row each, once). */
export const newAlerts = (now: Date, alerts: readonly Alert[]) => alerts.filter((a) => a.since !== null && a.since <= now.getTime() && a.since > now.getTime() - 10 * MIN);

const learnReport = (row: LearnReportRow): Record<string, unknown> => {
  try {
    return (JSON.parse(row.public) as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
};

/**
 * What the last learning run reported as a problem, and a night without any report. `started`: the
 * Worker has dispatched it before (so nothing is missing on the day it is first deployed).
 */
export function learnAlerts(now: Date, last: LearnReportRow | null, started: boolean): Alert[] {
  const { date, minutes } = ukClock(now);
  const over = minutes >= hmMinutes(LEARN.until);
  const due = over ? date : ukClock(new Date(now.getTime() - DAY)).date;
  if (!last || last.day < due) {
    if (!last && !started) return [];
    const [y, m, d] = due.split("-").map(Number);
    return [{ kind: "learning", message: `learning ${due}: no report (did learn.yml run?)`, since: ukWallToUtc(y, m, d, hmMinutes(LEARN.until) / 60, 0).getTime() }];
  }
  const problems = learnReport(last).problems;
  const since = Date.parse(last.updated_at);
  const list = Array.isArray(problems) ? problems.filter((p): p is string => typeof p === "string") : [];
  if (!list.length && last.status !== "ok") list.push(last.status);
  return list.map((p) => ({ kind: "learning", message: `learning ${last.day}: ${p.slice(0, 300)}`, since }));
}

/** The learning section of /health. */
export function learnHealth(last: LearnReportRow | null, learning: string) {
  if (!last) return { switch: learning, lastRun: "not run yet" };
  const { problems, coverage, themes, weightsChanged, insightsSheet, briefSheet, scheduleSheet, visits, steering } = learnReport(last);
  return { switch: learning, lastRun: last.updated_at, day: last.day, status: last.status, steering, coverage, themes, weightsChanged, insightsSheet, briefSheet, scheduleSheet, visits, problems };
}

/**
 * Buffer's public GraphQL schema (introspection works without a key): the input fields our
 * carousel and reel payloads depend on. A Buffer change shows up within the hour, before a slot.
 */
export const BUFFER_SCHEMA_QUERY = `query {
  CreatePostInput: __type(name: "CreatePostInput") { inputFields { name defaultValue type { kind } } }
  ImageAssetInput: __type(name: "ImageAssetInput") { inputFields { name } }
  VideoAssetInput: __type(name: "VideoAssetInput") { inputFields { name } }
  SchedulingType: __type(name: "SchedulingType") { enumValues { name } }
  TikTokPostMetadataInput: __type(name: "TikTokPostMetadataInput") { inputFields { name } }
  YoutubePostMetadataInput: __type(name: "YoutubePostMetadataInput") { inputFields { name } }
}`;

type SchemaData = {
  CreatePostInput?: { inputFields: { name: string; defaultValue?: string | null; type: { kind: string } }[] } | null;
  ImageAssetInput?: { inputFields: { name: string }[] } | null;
  VideoAssetInput?: { inputFields: { name: string }[] } | null;
  SchedulingType?: { enumValues: { name: string }[] } | null;
  TikTokPostMetadataInput?: { inputFields: { name: string }[] } | null;
  YoutubePostMetadataInput?: { inputFields: { name: string }[] } | null;
};

/** Fields we set on CreatePostInput (any other required field without a default is a problem). */
const CREATE_POST_FIELDS = ["text", "channelId", "mode", "dueAt", "assets", "schedulingType", "metadata", "needsApproval", "saveToDraft"];

/** `live`: also check the metadata fields of these channels. */
export function bufferSchemaProblems(data: SchemaData | null | undefined, live: readonly ChannelName[] = []): string[] {
  const p: string[] = [];
  const has = (t: { inputFields: { name: string }[] } | null | undefined, f: string) => !!t?.inputFields?.some((x) => x.name === f);
  for (const f of ["channelId", "mode", "dueAt", "assets", "schedulingType", "saveToDraft"]) if (!has(data?.CreatePostInput, f)) p.push(`CreatePostInput has no "${f}"`);
  for (const f of data?.CreatePostInput?.inputFields ?? [])
    if (f.type.kind === "NON_NULL" && f.defaultValue == null && !CREATE_POST_FIELDS.includes(f.name)) p.push(`CreatePostInput now requires "${f.name}"`);
  if (!has(data?.ImageAssetInput, "id")) p.push('ImageAssetInput has no "id" (carousel images)');
  if (!has(data?.VideoAssetInput, "id")) p.push('VideoAssetInput has no "id" (reels)');
  if (!data?.SchedulingType?.enumValues?.some((v) => v.name === "automatic")) p.push('SchedulingType has no "automatic"');
  if (live.includes("tiktok") && !has(data?.TikTokPostMetadataInput, "title")) p.push('TikTokPostMetadataInput has no "title"');
  if (live.includes("youtube")) for (const f of ["type", "title", "categoryId", "privacy", "madeForKids"]) if (!has(data?.YoutubePostMetadataInput, f)) p.push(`YoutubePostMetadataInput has no "${f}"`);
  return p;
}

/**
 * Start of the slot that `now` falls in (the latest slot start <= now). `socialChecks`: extra
 * social.yml check-run times (postNowCheckTimes), only known to the Worker.
 */
export function slotStart(wf: Workflow, now: Date, socialChecks: readonly Date[] = []): Date {
  const t = now.getTime();
  const dayStart = Math.floor(t / DAY) * DAY;
  let s: number;
  if (wf === "hourly.yml") {
    // Every hour at :05 (GH Archive publishes the previous hour a few minutes after the hour).
    s = Math.floor((t - 5 * MIN) / HOUR) * HOUR + 5 * MIN;
  } else if (wf === "metadata.yml") {
    // 00:40, 06:40, 12:40, 18:40
    s = Math.floor((t - 40 * MIN) / (6 * HOUR)) * 6 * HOUR + 40 * MIN;
  } else if (wf === "social.yml") {
    // 3 h and 1.5 h before each carousel post (UK local time)
    s = Math.max(...[...socialDispatchTimes(now), ...socialChecks].map((d) => d.getTime()).filter((x) => x <= t));
  } else {
    // 01:20 daily (after the 00:40 metadata refresh, so star history covers midnight)
    s = dayStart + 80 * MIN;
    if (s > t) s -= DAY;
  }
  return new Date(s);
}

export interface RunInfo {
  id: number;
  workflow: Workflow | string;
  /** queued | in_progress | completed | waiting | requested | pending */
  status: string;
  conclusion: string | null;
  createdAt: string;
  event: string;
  /** display_title; deploy-only runs (hide-repo) are named "… (deploy only)". */
  title?: string;
}

export const isActive = (r: RunInfo) => r.status !== "completed";

/**
 * A run "fills" a slot unless it was cancelled (e.g. superseded in the concurrency queue) or was
 * a deploy-only rebuild (hide-repo), which skips ingest and rank.
 */
const fillsSlot = (r: RunInfo) => r.conclusion !== "cancelled" && !/deploy only/i.test(r.title ?? "");

export interface Decision {
  workflow: Workflow;
  action: "dispatch" | "skip" | "idle";
  reason: string;
  /** Skipped because another run is waiting in the data-branch queue (worth logging). */
  blocked?: boolean;
}

export interface Plan {
  dispatch: Workflow | null;
  decisions: Decision[];
}

export interface PlanOptions {
  /** The site's data is older than the stale threshold (from /status.json). */
  stale?: boolean;
  /** Don't re-dispatch hourly for staleness more often than this. */
  staleRetryMs?: number;
  /** Extra social.yml check-run times for post-now carousels (postNowCheckTimes, from D1). */
  socialChecks?: readonly Date[];
}

/**
 * At most one dispatch per tick. Never dispatches a data-branch workflow while any data-branch run
 * is waiting behind another: GitHub keeps one pending run per concurrency group and a new one
 * would cancel it. social.yml (own group) only waits for its own runs.
 */
export function plan(now: Date, runs: readonly RunInfo[], opts: PlanOptions = {}): Plan {
  const ours = runs.filter((r) => (WORKFLOWS as readonly string[]).includes(r.workflow));
  // Only data-branch runs count for the queue rule; social.yml has its own concurrency group.
  const active = ours.filter((r) => (DATA_WORKFLOWS as readonly string[]).includes(r.workflow) && isActive(r));
  const decisions: Decision[] = [];
  let dispatch: Workflow | null = null;

  for (const wf of WORKFLOWS) {
    const mine = ours.filter((r) => r.workflow === wf);
    const start = slotStart(wf, now, opts.socialChecks).getTime();
    const filled = mine.some((r) => fillsSlot(r) && Date.parse(r.createdAt) >= start);
    const lastCreated = Math.max(0, ...mine.filter(fillsSlot).map((r) => Date.parse(r.createdAt)));
    const staleRetry = wf === "hourly.yml" && !!opts.stale && now.getTime() - lastCreated >= (opts.staleRetryMs ?? 50 * MIN);
    const due = !filled || staleRetry;
    const why = !filled ? `slot ${new Date(start).toISOString().slice(0, 16)}Z not run yet` : "site data is stale";

    if (!due) decisions.push({ workflow: wf, action: "idle", reason: "slot already run" });
    else if (mine.some(isActive)) decisions.push({ workflow: wf, action: "skip", reason: `${why}, but a run is already queued or in progress` });
    else if (wf !== "social.yml" && active.length >= 2) decisions.push({ workflow: wf, action: "skip", blocked: true, reason: `${why}, but another run is already waiting in the data-branch queue` });
    else if (dispatch) decisions.push({ workflow: wf, action: "skip", reason: `${why}; one dispatch per tick (${dispatch} first)` });
    else {
      dispatch = wf;
      decisions.push({ workflow: wf, action: "dispatch", reason: why });
    }
  }
  return { dispatch, decisions };
}

/**
 * Backup gate for the workflows' own GitHub `schedule` triggers: run only if the Worker hasn't
 * already covered this slot and nothing of this workflow is queued or running.
 */
export function gate(wf: Workflow, now: Date, runs: readonly RunInfo[], selfRunId: number): { run: boolean; reason: string } {
  const others = runs.filter((r) => r.workflow === wf && r.id !== selfRunId);
  const busy = others.find(isActive);
  if (busy) return { run: false, reason: `run ${busy.id} is already ${busy.status}` };
  const start = slotStart(wf, now).getTime();
  const filled = others.find((r) => fillsSlot(r) && Date.parse(r.createdAt) >= start);
  if (filled) return { run: false, reason: `slot ${new Date(start).toISOString().slice(0, 16)}Z already ran (run ${filled.id}, ${filled.event})` };
  return { run: true, reason: "slot not covered yet" };
}

/** GitHub REST run object -> RunInfo. */
export function toRunInfo(r: {
  id: number;
  path?: string;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  event: string;
  display_title?: string;
}): RunInfo {
  return {
    id: r.id,
    workflow: (r.path ?? "").split("/").pop()?.split("@")[0] ?? "",
    status: r.status ?? "queued",
    conclusion: r.conclusion,
    createdAt: r.created_at,
    event: r.event,
    title: r.display_title,
  };
}

export interface SiteStatusResult {
  rankedAt: string | null;
  ageMs: number | null;
  /** Why the status couldn't be read (shown on /health), null when it was. */
  error: string | null;
}

/**
 * Reads the site's /status.json (written by scripts/emit-static.tsx: { rankedAt, builtAt,
 * trackingSince }). Never throws; every failure comes back as `error` so /health can say why.
 */
export async function readSiteStatus(fetchImpl: typeof fetch, siteUrl: string, now: Date, userAgent: string): Promise<SiteStatusResult> {
  const fail = (error: string): SiteStatusResult => ({ rankedAt: null, ageMs: null, error });
  let res: Response;
  try {
    // Cache-busting query: the edge must never hand us an old copy.
    res = await fetchImpl(`${siteUrl.replace(/\/$/, "")}/status.json?t=${now.getTime()}`, {
      headers: { "User-Agent": userAgent, Accept: "application/json" },
      cache: "no-store",
    });
  } catch (e) {
    return fail(`fetch failed: ${String((e as Error)?.message ?? e)}`);
  }
  const body = await res.text().catch(() => "");
  if (!res.ok) return fail(`HTTP ${res.status}: ${body.replace(/\s+/g, " ").slice(0, 120)}`);
  let parsed: { rankedAt?: unknown };
  try {
    parsed = JSON.parse(body) as { rankedAt?: unknown };
  } catch {
    return fail(`not JSON (${res.headers.get("content-type") ?? "no content-type"}): ${body.replace(/\s+/g, " ").slice(0, 120)}`);
  }
  if (typeof parsed.rankedAt !== "string") return fail("status.json has no rankedAt");
  const t = Date.parse(parsed.rankedAt);
  if (!Number.isFinite(t)) return fail(`bad rankedAt: ${parsed.rankedAt}`);
  return { rankedAt: parsed.rankedAt, ageMs: now.getTime() - t, error: null };
}

// ---------------------------------------------------------------------------
// Competitors (steps of learn.yml, D1 competitor_reads)
// ---------------------------------------------------------------------------

/** One source on one UK day. `reason` is a fixed code from the reader, never page text. */
export interface CompetitorReadRow {
  day: string;
  source: string;
  status: string;
  method: string | null;
  posts: number;
  reason: string | null;
  updated_at: string;
}

/** Instagram refused us, as opposed to a page that changed or a network error. */
const isBlocked = (r: CompetitorReadRow) => ["login_wall", "http_401", "http_403", "http_429", "robots"].includes(r.reason ?? "");
/** A reading that never finished is a failed one. */
const unread = (now: Date, r: CompetitorReadRow) => r.status === "failed" || (r.status === "started" && now.getTime() - Date.parse(r.updated_at) > HOUR);

/** Per source: when it was last read and how the last try went. Rows newest day first. */
export function competitorsHealth(rows: readonly CompetitorReadRow[], sources: readonly string[]) {
  return Object.fromEntries(
    sources.map((s) => {
      const mine = rows.filter((r) => r.source === s);
      const [last] = mine;
      if (!last) return [s, { lastRead: "not read yet" }];
      const read = mine.find((r) => r.status === "ok" || r.status === "partial");
      return [s, { lastRead: read?.updated_at ?? "never", lastTry: last.updated_at, status: last.status, method: last.method, posts: last.posts, blocked: isBlocked(last), reason: last.reason }];
    }),
  );
}

/** Sources not read on the last night that is over; nothing before the first run ever. */
export function competitorAlerts(now: Date, rows: readonly CompetitorReadRow[], sources: readonly string[]): Alert[] {
  if (!rows.length) return [];
  const { date, minutes } = ukClock(now);
  const over = minutes >= hmMinutes(LEARN.until);
  const due = over ? date : ukClock(new Date(now.getTime() - DAY)).date;
  const [y, m, d] = due.split("-").map(Number);
  const end = ukWallToUtc(y, m, d, hmMinutes(LEARN.until) / 60, 0).getTime();
  return sources.flatMap((s): Alert[] => {
    const last = rows.find((r) => r.source === s);
    if (!last || last.day < due) return [{ kind: "competitors", message: `competitors ${due}: ${s} was not tried (did learn.yml run?)`, since: end }];
    if (!unread(now, last)) return [];
    return [{ kind: "competitors", message: `competitors ${last.day}: ${s} not read${isBlocked(last) ? ", blocked" : ""} (${last.reason ?? "the step stopped"})`, since: Date.parse(last.updated_at) + (last.status === "started" ? HOUR : 0) }];
  });
}

// ---------------------------------------------------------------------------
// Weekly long-form YouTube video (longform.yml, own concurrency group)
// ---------------------------------------------------------------------------

/**
 * UK local. render: Saturday from, Sunday until (no start after it), again after retryMin while the
 * week's video isn't there. The rest is Sunday: check looks at the scheduled video once, follow runs
 * every tick from the publish time until it is public and the teasers are sent. Times must match
 * config/longform.json (a test checks).
 */
export const LONGFORM = {
  workflow: "longform.yml",
  render: { from: "10:00", until: "14:00", retryMin: 120, maxRuns: 6 },
  check: "12:00",
  publish: "17:00",
  follow: { until: "19:20" },
  teaserLatest: "19:00",
  teaserCheckMin: 30,
} as const;

export interface LongformRow {
  id: string;
  mode: string;
  week: string;
  publish_at: string;
  status: string;
  variant: string | null;
  title: string | null;
  youtube_id: string | null;
  privacy: string | null;
  processing: string | null;
  duration_sec: number | null;
  thumbnail: string | null;
  problem: string | null;
  note: string | null;
  attempts: number;
  updated_at: string;
}

export interface LongformTeaserRow {
  video_id: string;
  channel: string;
  slot_at: string;
  status: string;
  link: string | null;
  note: string | null;
  updated_at: string;
}

const longformUndone = (r: LongformRow | undefined) => !r || r.status === "WORKING" || r.status === "FAILED";
const longformAt = (sunday: string, hm: string, plusDays = 0) => {
  const [y, m, d] = sunday.split("-").map(Number);
  return ukWallToUtc(y, m, d + plusDays, Number(hm.slice(0, 2)), Number(hm.slice(3, 5))).getTime();
};
/** The Sunday of the week whose render window is open or was last open. */
const longformSunday = (now: Date): string => {
  const { date } = ukClock(now);
  const noon = Date.parse(`${date}T12:00:00Z`);
  const day = new Date(noon).getUTCDay();
  return new Date(noon + (day === 6 ? DAY : -day * DAY)).toISOString().slice(0, 10);
};

export function longformDecision(now: Date, runs: readonly RunInfo[], mode: string, rows: readonly LongformRow[], teasers: readonly LongformTeaserRow[]): { dispatch: boolean; reason: string } {
  const t = now.getTime();
  const mine = runs.filter((r) => r.workflow === LONGFORM.workflow && r.conclusion !== "cancelled");
  const busy = runs.find((r) => r.workflow === LONGFORM.workflow && isActive(r));
  if (busy) return { dispatch: false, reason: `longform run ${busy.id} is already ${busy.status}` };
  const since = (from: number) => mine.filter((r) => Date.parse(r.createdAt) >= from);
  const sunday = longformSunday(now);

  const from = longformAt(sunday, LONGFORM.render.from, -1);
  if (t >= from && t < longformAt(sunday, LONGFORM.render.until)) {
    const row = rows.find((r) => r.mode === mode && r.id === `longform-${sunday}`);
    if (longformUndone(row)) {
      const ran = since(from);
      if (ran.length >= LONGFORM.render.maxRuns) return { dispatch: false, reason: `longform already ran ${ran.length} times for ${sunday}` };
      if (since(t - LONGFORM.render.retryMin * MIN).length) return { dispatch: false, reason: `longform ran less than ${LONGFORM.render.retryMin} min ago` };
      return { dispatch: true, reason: `${ran.length ? "retry" : "render"} of the ${sunday} video (mode ${mode})` };
    }
  }

  // Only live videos have anything to follow.
  const live = rows.find((r) => r.mode === "live" && r.week === sunday && ["IN_FLIGHT", "CHECK", "UPLOADED", "PUBLIC"].includes(r.status));
  if (!live) return { dispatch: false, reason: "no long-form video to render or follow now" };
  const check = longformAt(sunday, LONGFORM.check);
  if (live.status !== "PUBLIC" && t >= check && t < check + HOUR && !since(check).length) return { dispatch: true, reason: `check the scheduled video ${live.id}` };
  const own = teasers.filter((x) => x.video_id === live.id);
  if (t >= longformAt(sunday, LONGFORM.publish) && t < longformAt(sunday, LONGFORM.follow.until)) {
    if (live.status !== "PUBLIC") return { dispatch: true, reason: `confirm that ${live.id} is public` };
    const open = own.find((x) => x.status === "READY" || x.status === "FAILED");
    if (open) return { dispatch: true, reason: `send the ${open.channel} teaser of ${live.id}` };
  }
  for (const x of own) {
    const due = Date.parse(x.slot_at) + LONGFORM.teaserCheckMin * MIN;
    if (["SCHEDULED", "CHECK", "IN_FLIGHT"].includes(x.status) && t >= due && t < due + HOUR && !since(due).length) return { dispatch: true, reason: `check the ${x.channel} teaser of ${live.id}` };
  }
  return { dispatch: false, reason: `long-form video ${live.id}: nothing to do now` };
}

/** `started`: longform.yml was dispatched for this week (nothing is missing before its first weekend). */
export function longformAlerts(now: Date, mode: string, rows: readonly LongformRow[], teasers: readonly LongformTeaserRow[], started: boolean): Alert[] {
  const t = now.getTime();
  const alerts: Alert[] = [];
  const add = (message: string, since: number) => {
    if (since <= t && t - since < ALERT_WINDOW_MS) alerts.push({ kind: "longform", message: `long-form video ${message}`, since });
  };
  const sunday = longformSunday(now);
  const row = rows.find((r) => r.mode === mode && r.id === `longform-${sunday}`);
  if (mode !== "dry-run" && started && longformUndone(row)) add(`${sunday}: not rendered in time${row?.note ? ` (${row.note.slice(0, 200)})` : ""}`, longformAt(sunday, LONGFORM.render.until));
  for (const r of rows.filter((x) => x.mode !== "dry-run")) {
    const at = Date.parse(r.publish_at);
    const seen = Date.parse(r.updated_at);
    // Looked at every few minutes after its time: one alert, not one per look.
    const since = r.mode === "live" && seen > at + 10 * MIN ? at + 10 * MIN : seen;
    const name = `${r.id} (${r.mode})`;
    if (r.problem) add(`${name}: ${r.problem.slice(0, 300)}`, since);
    else if (r.status === "CHECK") add(`${name}: unclear if the upload arrived (${(r.note ?? "").slice(0, 160)}); look in YouTube Studio`, since);
    else if (r.status === "ERROR") add(`${name}: ${(r.note ?? "ERROR").slice(0, 200)}`, since);
    else if (r.status === "IN_FLIGHT") add(`${name}: the upload was interrupted`, seen + 3.5 * HOUR);
    else if (r.mode === "live" && r.status === "UPLOADED") add(`${name}: not confirmed public after its time`, at + 25 * MIN);
    if (r.thumbnail === "failed") add(`${name}: ${(r.note ?? "the thumbnail was refused").slice(0, 300)}`, seen);
  }
  for (const x of teasers) {
    const slot = Date.parse(x.slot_at);
    const name = `teaser on ${x.channel} (${x.video_id})`;
    if (["ERROR", "NEEDS_REVIEW", "CHECK", "SKIPPED"].includes(x.status)) add(`${name}: ${x.status}${x.note ? ` ${x.note.slice(0, 200)}` : ""}`, Date.parse(x.updated_at));
    else if (x.status === "READY" || x.status === "FAILED") add(`${name}: not sent${x.note ? ` (${x.note.slice(0, 200)})` : ""}`, longformAt(ukClock(new Date(slot)).date, LONGFORM.follow.until) + 10 * MIN);
    else if (x.status !== "PUBLISHED") add(`${name}: not confirmed sent`, slot + ALERT_AFTER_MS + 30 * MIN);
  }
  return alerts;
}

/** The longform section of /health. Unlisted ids of private tests are not shown (the page is public). */
export function longformHealth(mode: string, rows: readonly LongformRow[], teasers: readonly LongformTeaserRow[]) {
  return {
    mode,
    schedule: `render Sat ${LONGFORM.render.from} UK, public Sun ${LONGFORM.publish} UK`,
    videos: rows.slice(-4).reverse().map((r) => ({
      id: r.id,
      mode: r.mode,
      week: r.week,
      topic: r.variant,
      status: r.status,
      attempts: r.attempts,
      ...(r.status === "PUBLIC" && r.youtube_id ? { title: r.title, link: `https://www.youtube.com/watch?v=${r.youtube_id}` } : {}),
      privacy: r.privacy,
      processing: r.processing,
      seconds: r.duration_sec,
      thumbnail: r.thumbnail,
      problem: r.problem?.slice(0, 300) ?? null,
      note: r.note?.slice(0, 200) ?? null,
      teasers: teasers.filter((x) => r.mode === "live" && x.video_id === r.id).map((x) => ({ channel: x.channel, at: x.slot_at, status: x.status, link: x.link, note: x.note?.slice(0, 200) ?? null })),
    })),
  };
}
