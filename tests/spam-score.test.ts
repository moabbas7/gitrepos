import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mapSpamSignals, type RawSpamRepo } from "../jobs/lib/github";
import { hasLureKeyword, levelFor, scoreRepo, SPAM_HIDE_SCORE, verdictFromSignals } from "../jobs/lib/spam";
import { NOW } from "./helpers";
import { daysAgo, signals } from "./spam-signals";

const exeRelease = (d: number, name = "tool.exe") => ({ createdAt: daysAgo(d), assets: [name] });
const pts = (s: ReturnType<typeof scoreRepo>, prefix: string) =>
  s.reasons.filter((r) => r.slice(3).startsWith(prefix) || r.includes(prefix)).map((r) => Number(r.slice(1, 2)));

describe("spam score: individual signals", () => {
  it("an established repo scores 0", () => {
    expect(scoreRepo(signals(), NOW)).toEqual({ score: 0, level: "ok", reasons: [] });
  });

  it("owner created < 1 day before the repo: +3; < 30 days: +1", () => {
    const repoCreated = daysAgo(3);
    const fresh = scoreRepo(signals({ createdAt: repoCreated, ownerCreatedAt: new Date(Date.parse(repoCreated) - 66_000).toISOString() }), NOW);
    expect(fresh.score).toBe(3);
    expect(fresh.reasons[0]).toContain("66 s before the repo");
    expect(scoreRepo(signals({ createdAt: daysAgo(3), ownerCreatedAt: daysAgo(20) }), NOW).score).toBe(1);
    expect(scoreRepo(signals({ createdAt: daysAgo(3), ownerCreatedAt: daysAgo(40) }), NOW).score).toBe(0);
  });

  it("a repo transferred to a newer owner (repo older than owner) is not penalised", () => {
    expect(scoreRepo(signals({ createdAt: daysAgo(3000), ownerCreatedAt: daysAgo(10) }), NOW).score).toBe(0);
  });

  it("owner with <= 2 public repos: +1 (users only)", () => {
    expect(scoreRepo(signals({ ownerRepos: 1 }), NOW).score).toBe(1);
    expect(scoreRepo(signals({ ownerRepos: 3 }), NOW).score).toBe(0);
    expect(scoreRepo(signals({ ownerRepos: null }), NOW).score).toBe(0); // organization
  });

  it("releases with only executables/archives: +2, and +1 more for >= 5 within 7 days", () => {
    expect(scoreRepo(signals({ releases: [exeRelease(10)] }), NOW).score).toBe(2);
    expect(scoreRepo(signals({ releases: [exeRelease(10, "payload.rar")] }), NOW).score).toBe(2);
    const burst = [1, 2, 3, 4, 5].map((d) => exeRelease(d));
    expect(scoreRepo(signals({ releases: burst }), NOW).score).toBe(3);
    // Spread over more than 7 days: no burst point.
    const spread = [1, 4, 8, 12, 16].map((d) => exeRelease(d));
    expect(scoreRepo(signals({ releases: spread }), NOW).score).toBe(2);
  });

  it("cross-platform releases (with non-Windows binaries or checksums) don't count", () => {
    const mixed = { createdAt: daysAgo(2), assets: ["tool.exe", "tool-linux-x64.tar.gz", "tool.dmg", "SHA256SUMS"] };
    expect(scoreRepo(signals({ releases: [mixed] }), NOW).score).toBe(0);
    expect(scoreRepo(signals({ releases: [{ createdAt: daysAgo(2), assets: [] }] }), NOW).score).toBe(0);
  });

  it("lure keywords count only together with a star spike: +2", () => {
    const spike = { createdAt: daysAgo(4), stars: 8000 };
    expect(scoreRepo(signals({ ...spike, description: "Free Robux generator" }), NOW).score).toBe(2);
    expect(scoreRepo(signals({ ...spike, name: "valorant-aimbot" }), NOW).score).toBe(2);
    expect(scoreRepo(signals({ ...spike, topics: ["mod-menu"] }), NOW).score).toBe(2);
    // Same keywords on a long-standing project: nothing.
    expect(scoreRepo(signals({ description: "Nintendo emulator", stars: 50_000, createdAt: daysAgo(3000) }), NOW).score).toBe(0);
    // Spike without keywords: nothing.
    expect(scoreRepo(signals({ ...spike, description: "A fast database" }), NOW).score).toBe(0);
  });

  it("keyword matching is whole-word", () => {
    expect(hasLureKeyword({ name: "crackle-audio", description: null, topics: [] })).toBe(false);
    expect(hasLureKeyword({ name: "cheatsheet", description: "React cheatsheet", topics: [] })).toBe(false);
    expect(hasLureKeyword({ name: "x", description: "Xbox Series compatibility layer for RTX", topics: [] })).toBe(true);
    expect(hasLureKeyword({ name: "fortnite_cheat", description: null, topics: [] })).toBe(true);
  });

  it("tiny codebase with many stars and a release: +2", () => {
    const rel = [{ createdAt: daysAgo(30), assets: ["app.tar.gz"] }];
    expect(scoreRepo(signals({ diskUsageKb: 40, stars: 3000, releases: rel }), NOW).score).toBe(2);
    expect(scoreRepo(signals({ diskUsageKb: 40, stars: 3000 }), NOW).score).toBe(0); // nothing to download
    expect(scoreRepo(signals({ diskUsageKb: 40, stars: 100, releases: rel }), NOW).score).toBe(0); // few stars
  });

  it("> 60% of sampled fork owners empty or brand-new: +2 (needs >= 10 forks)", () => {
    const empty = { forkedAt: daysAgo(1), ownerCreatedAt: daysAgo(400), ownerRepos: 1, ownerFollowers: 0 };
    const young = { forkedAt: daysAgo(1), ownerCreatedAt: daysAgo(3), ownerRepos: 5, ownerFollowers: 2 };
    const real = { forkedAt: daysAgo(1), ownerCreatedAt: daysAgo(900), ownerRepos: 12, ownerFollowers: 0 };
    expect(scoreRepo(signals({ forkOwners: [...Array(5).fill(empty), ...Array(3).fill(young), ...Array(2).fill(real)] }), NOW).score).toBe(2);
    expect(scoreRepo(signals({ forkOwners: [...Array(5).fill(empty), ...Array(5).fill(real)] }), NOW).score).toBe(0);
    expect(scoreRepo(signals({ forkOwners: Array(9).fill(empty) }), NOW).score).toBe(0); // too few
  });

  it("falls back to stargazers when GitHub returns them", () => {
    const sg = Array.from({ length: 25 }, () => ({ starredAt: daysAgo(1), userCreatedAt: daysAgo(3) }));
    expect(scoreRepo(signals({ stargazers: sg }), NOW).score).toBe(2);
  });
});

describe("spam score: levels", () => {
  it("hide >= 6, review 4-5, ok < 4", () => {
    expect([0, 3, 4, 5, 6, 9].map(levelFor)).toEqual(["ok", "ok", "review", "review", "hide", "hide"]);
  });

  it("a brand-new account's first real project only reaches review", () => {
    const repoCreated = daysAgo(2);
    const s = signals({
      createdAt: repoCreated,
      ownerCreatedAt: new Date(Date.parse(repoCreated) - 3600_000).toISOString(),
      ownerRepos: 1,
      stars: 4000, // went viral
      description: "A tiny terminal file manager written in Rust",
      diskUsageKb: 900,
      releases: [{ createdAt: daysAgo(1), assets: ["fm-x86_64-linux.tar.gz", "fm-aarch64-apple-darwin.tar.gz", "fm.exe"] }],
    });
    const r = scoreRepo(s, NOW);
    expect(r.level).toBe("review");
    expect(r.score).toBe(4);
  });

  it("an old organisation with a huge spike stays ok", () => {
    const s = signals({ ownerRepos: null, ownerCreatedAt: daysAgo(4000), createdAt: daysAgo(5), stars: 20_000, description: "Open-weights model inference server" });
    expect(scoreRepo(s, NOW).level).toBe("ok");
  });

  it("verdictFromSignals marks isSpam only for hide", () => {
    expect(verdictFromSignals(signals(), NOW)).toMatchObject({ isSpam: false, level: "ok", score: 0, checkedAt: NOW.toISOString() });
    const lure = signals({ ownerRepos: 1, releases: [1, 2, 3, 4, 5].map((d) => exeRelease(d)), createdAt: daysAgo(6), ownerCreatedAt: daysAgo(6.5) });
    expect(verdictFromSignals(lure, NOW)).toMatchObject({ isSpam: true, level: "hide" });
  });
});

describe("spam score: trustno1-coder/VIctory-NVIDIA (real API response, 2026-11-29)", () => {
  // Captured from GitHub GraphQL with the exact fragment GitHub.spamSignals() sends.
  const raw = JSON.parse(readFileSync("tests/fixtures/victory-nvidia.spam.json", "utf8")) as RawSpamRepo;
  const captured = new Date("2026-11-29T12:55:26Z");
  const s = mapSpamSignals(raw);

  it("maps the raw response", () => {
    expect(s.ownerRepos).toBe(1);
    expect(Date.parse(s.createdAt!) - Date.parse(s.ownerCreatedAt!)).toBe(66_000);
    expect(s.releases.length).toBe(10);
    expect(s.releases.every((r) => r.assets.length === 1 && r.assets[0] === "victory.exe")).toBe(true);
    expect(s.stargazers).toEqual([]); // GitHub no longer lists stargazers
  });

  it("would have been hidden by the automatic score alone", () => {
    const r = scoreRepo(s, captured);
    expect(r.level).toBe("hide");
    expect(r.score).toBeGreaterThanOrEqual(SPAM_HIDE_SCORE);
    expect(r.score).toBe(9);
    expect(pts(r, "owner account created")).toEqual([3]);
    expect(r.reasons.join("\n")).toMatch(/owner has 1 public repo\b/);
    expect(r.reasons.join("\n")).toMatch(/only executables\/archives \(victory\.exe\)/);
    expect(r.reasons.join("\n")).toMatch(/executable releases within 7 days/);
    expect(r.reasons.join("\n")).toMatch(/lure keywords with a star spike/);
  });
});
