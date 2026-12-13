/**
 * Spam / malware-lure guard (spec §4.3, extended).
 *
 * GitHub no longer lists stargazers (REST 404, GraphQL totalCount 0, even for big repos), so the
 * original "young stargazer" check rarely has a sample. The guard now scores signals GitHub still
 * exposes, fetched by GitHub.spamSignals() for the biggest movers only:
 *
 *   owner created < 1 day before the repo ............................ +3  (< 30 days: +1)
 *   owner has <= 2 public repos ...................................... +1
 *   releases whose assets are only executables / archives ........... +2
 *   >= 5 such releases within 7 days ................................. +1
 *   lure keywords (crack, cheat, injector, …) AND a star spike ....... +2
 *   tiny codebase (< 200 KB) with > 500 stars AND a release .......... +2
 *   > 60% of sampled fork owners (or stargazers) are empty/new ....... +2
 *
 * hide >= 6 (excluded everywhere), review 4–5 (shown, listed in the run summary), ok < 4.
 * A brand-new account with one repo scores 4 at most: legitimate first projects stay visible.
 * Pure functions; fully unit-tested.
 */
import type { SpamLevel, SpamVerdict } from "./types";

const DAY = 86_400_000;

// ---------------------------------------------------------------------------
// Legacy stargazer sample (still used as one signal whenever GitHub returns data)
// ---------------------------------------------------------------------------

export interface StargazerSample {
  starredAt: string;
  userCreatedAt: string;
}

export interface SpamConfig {
  youngAccountDays: number;
  threshold: number; // ratio strictly above which the repo is flagged
  minSample: number; // below this, never flag (not enough evidence)
}

export const DEFAULT_SPAM_CONFIG: SpamConfig = { youngAccountDays: 7, threshold: 0.8, minSample: 20 };

/** Share of stargazers whose accounts were < 7 days old when they starred. */
export function evaluateStargazers(
  sample: StargazerSample[],
  now: Date,
  cfg: SpamConfig = DEFAULT_SPAM_CONFIG,
): { isSpam: boolean; ratio: number; sampled: number; checkedAt: string } {
  const valid = sample.filter((s) => !Number.isNaN(Date.parse(s.starredAt)) && !Number.isNaN(Date.parse(s.userCreatedAt)));
  const young = valid.filter((s) => Date.parse(s.starredAt) - Date.parse(s.userCreatedAt) < cfg.youngAccountDays * DAY);
  const ratio = valid.length ? young.length / valid.length : 0;
  return {
    isSpam: valid.length >= cfg.minSample && ratio > cfg.threshold,
    ratio: Math.round(ratio * 1000) / 1000,
    sampled: valid.length,
    checkedAt: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Signal scoring
// ---------------------------------------------------------------------------

export interface ForkOwnerSample {
  forkedAt: string;
  /** null for owners GitHub doesn't describe (ghost/bot accounts). */
  ownerCreatedAt: string | null;
  ownerRepos: number;
  ownerFollowers: number;
}

export interface ReleaseSample {
  createdAt: string;
  assets: string[]; // asset file names
}

export interface SpamSignals {
  name: string;
  description: string | null;
  topics: string[];
  stars: number;
  createdAt: string | null;
  ownerCreatedAt: string | null;
  /** null for organizations (repo count isn't a useful signal there). */
  ownerRepos: number | null;
  diskUsageKb: number | null;
  releases: ReleaseSample[];
  forkOwners: ForkOwnerSample[];
  stargazers: StargazerSample[];
}

export const SPAM_HIDE_SCORE = 6;
export const SPAM_REVIEW_SCORE = 4;

/** Executables and archives: what malware lures ship as release assets. */
const LURE_ASSET = /\.(exe|msi|scr|dll|bat|cmd|com|ps1|vbs|zip|rar|7z)$/i;
/**
 * Checksum and signature sidecars ("SHA256SUMS.txt", "app.exe.sha256", "app.zip.asc"). They prove
 * nothing about what the release ships, so they don't stop a release counting as executables-only
 * (skuza-oss/vodka, 2026-12: Setup.exe + win64.zip + SHA256SUMS.txt in every release).
 */
const SIDECAR_ASSET = /(^(sha(1|256|512)?sums?|checksums?|md5sums?)(\.txt)?$)|\.(sha1|sha256|sha512|md5|sig|asc|minisig|sum)$/i;

/** Every asset is an executable or archive, ignoring checksum/signature sidecars. */
export function isLureRelease(assets: readonly string[]): boolean {
  const real = assets.filter((a) => !SIDECAR_ASSET.test(a));
  return real.length > 0 && real.every((a) => LURE_ASSET.test(a));
}

/**
 * Lure vocabulary. Matched as whole words in the name, description and topics, and only counted
 * together with a star spike, so a long-standing emulator or game-mod project isn't penalised.
 */
const LURE_WORDS = [
  "crack", "cracked", "cheat", "cheats", "aimbot", "wallhack", "esp hack", "injector", "executor", "spoofer",
  "hwid", "keygen", "activator", "activation", "unlocker", "mod menu", "modmenu", "emulator", "compatibility layer",
  "bypass", "free download", "free robux", "robux", "free vbucks", "loader", "license key", "serial key",
  "premium unlocked", "hack tool", "undetected", "kms",
];
const LURE_RE = new RegExp(`(^|[^a-z0-9])(${LURE_WORDS.map((w) => w.replace(/ /g, "[\\s_-]+")).join("|")})([^a-z0-9]|$)`, "i");

export function hasLureKeyword(s: Pick<SpamSignals, "name" | "description" | "topics">): boolean {
  const text = [s.name.replace(/[-_.]/g, " "), s.description ?? "", ...s.topics.map((t) => t.replace(/-/g, " "))].join(" | ");
  return LURE_RE.test(text);
}

function days(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const d = (Date.parse(b) - Date.parse(a)) / DAY;
  return Number.isFinite(d) ? d : null;
}

export interface SpamScore {
  score: number;
  level: SpamLevel;
  reasons: string[];
}

export function levelFor(score: number): SpamLevel {
  return score >= SPAM_HIDE_SCORE ? "hide" : score >= SPAM_REVIEW_SCORE ? "review" : "ok";
}

export function scoreRepo(s: SpamSignals, now: Date): SpamScore {
  const reasons: string[] = [];
  let score = 0;
  const add = (pts: number, why: string) => {
    score += pts;
    reasons.push(`+${pts} ${why}`);
  };

  // Owner account age when the repo was created. Negative = the repo is older than its owner
  // (transferred to a newer account or org): not a signal.
  const ownerAgeRaw = days(s.ownerCreatedAt, s.createdAt);
  const ownerAge = ownerAgeRaw !== null && ownerAgeRaw >= 0 ? ownerAgeRaw : null;
  if (ownerAge !== null && ownerAge < 1) add(3, `owner account created ${fmtAge(ownerAge)} before the repo`);
  else if (ownerAge !== null && ownerAge < 30) add(1, `owner account created ${Math.floor(ownerAge)} days before the repo`);

  if (s.ownerRepos !== null && s.ownerRepos <= 2) add(1, `owner has ${s.ownerRepos} public repo${s.ownerRepos === 1 ? "" : "s"}`);

  // Releases that ship only executables / archives.
  const lureReleases = s.releases.filter((r) => isLureRelease(r.assets));
  if (lureReleases.length) {
    add(2, `${lureReleases.length} release${lureReleases.length === 1 ? "" : "s"} with only executables/archives (${[...new Set(lureReleases.flatMap((r) => r.assets))].slice(0, 3).join(", ")})`);
    const times = lureReleases.map((r) => Date.parse(r.createdAt)).filter(Number.isFinite).sort((a, b) => a - b);
    let burst = 0;
    for (let i = 0, j = 0; j < times.length; j++) {
      while (times[j] - times[i] > 7 * DAY) i++;
      burst = Math.max(burst, j - i + 1);
    }
    if (burst >= 5) add(1, `${burst} executable releases within 7 days`);
  }

  // Lure keywords together with a sudden star spike.
  const age = days(s.createdAt, now.toISOString());
  const perDay = age !== null ? s.stars / Math.max(age, 1) : 0;
  const spike = age !== null && age < 30 && perDay > 300;
  if (spike && hasLureKeyword(s)) add(2, `lure keywords with a star spike (${Math.round(perDay)} stars/day since creation)`);

  // Almost no code, many stars, and something to download.
  if (s.diskUsageKb !== null && s.diskUsageKb < 200 && s.stars > 500 && s.releases.some((r) => r.assets.length > 0)) {
    add(2, `${s.diskUsageKb} KB of code with ${s.stars} stars and release downloads`);
  }

  // Engagement from empty or brand-new accounts (forks; stargazers if GitHub ever returns them).
  const forks = s.forkOwners.filter((f) => !Number.isNaN(Date.parse(f.forkedAt)));
  const emptyForks = forks.filter((f) => {
    const a = days(f.ownerCreatedAt, f.forkedAt);
    return (f.ownerRepos <= 1 && f.ownerFollowers === 0) || (a !== null && a < 7);
  });
  const stars = evaluateStargazers(s.stargazers, now);
  if (forks.length >= 10 && emptyForks.length / forks.length > 0.6) {
    add(2, `${Math.round((emptyForks.length / forks.length) * 100)}% of ${forks.length} sampled fork owners are empty or new accounts`);
  } else if (stars.sampled >= DEFAULT_SPAM_CONFIG.minSample && stars.ratio > 0.6) {
    add(2, `${Math.round(stars.ratio * 100)}% of ${stars.sampled} sampled stargazers are new accounts`);
  }

  return { score, level: levelFor(score), reasons };
}

function fmtAge(d: number): string {
  const s = d * 86_400;
  if (s < 120) return `${Math.max(0, Math.round(s))} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

export function verdictFromSignals(s: SpamSignals, now: Date): SpamVerdict {
  const r = scoreRepo(s, now);
  const st = evaluateStargazers(s.stargazers, now);
  return {
    isSpam: r.level === "hide",
    level: r.level,
    score: r.score,
    reasons: r.reasons,
    ratio: st.ratio,
    sampled: st.sampled,
    checkedAt: now.toISOString(),
  };
}

/**
 * A verdict is reused for 7 days before re-checking. Verdicts from the old stargazer-only guard
 * (no `level`) are never fresh, so every repo gets scored by the new guard once.
 */
export function verdictIsFresh(v: SpamVerdict | undefined, now: Date, maxAgeDays = 7): boolean {
  return !!v && !!v.level && now.getTime() - Date.parse(v.checkedAt) < maxAgeDays * DAY;
}
