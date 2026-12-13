import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  countPublishedRepos,
  listHidden,
  listModeration,
  listPageCandidates,
  listPublishedRepos,
  type Digest,
  type Ranking,
} from "@/lib/db/public";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { filterHidden, hiddenHash, hiddenHashes, hiddenSet, isHidden, normalizeRepoRef, ON_SITE_REPO_SQL, VISIBLE_REPO_SQL } from "@/lib/site-data/hidden";
import type { RepoCardData } from "@/lib/types";
import { syncRepos, syncSpamVerdicts } from "../jobs/lib/repo-sync";
import { topRankedIds } from "../jobs/lib/spam-check";
import { buildSite } from "@/lib/site-data/load";
import { EMPTY_SNAPSHOT } from "@/lib/site-data/types";
import { emitStatic } from "../scripts/emit-static";
import { parseModerationArgs } from "../scripts/moderate";
import { meta, NOW } from "./helpers";

function db() {
  const d = sqliteDb();
  applyMigrations(d);
  return d;
}

async function addRepo(d: ReturnType<typeof db>, id: number, over: Record<string, string | number | null> = {}) {
  const row: Record<string, string | number | null> = {
    id,
    owner: `o${id}`,
    name: `r${id}`,
    full_name: `o${id}/r${id}`,
    topics: "[]",
    stars: 100,
    meta_refreshed_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...over,
  };
  const cols = Object.keys(row);
  await d.run(`INSERT INTO repos (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, Object.values(row));
}

const block = (d: ReturnType<typeof db>, fullName: string, repoId: number | null, action = "hide") =>
  d.run("INSERT INTO repo_blocklist (full_name, repo_id, action, reason, created_at) VALUES (?, ?, ?, 'test', ?)", [
    fullName,
    repoId,
    action,
    NOW.toISOString(),
  ]);

const card = (id: number, rank: number): RepoCardData =>
  ({ id, rank, owner: `o${id}`, name: `r${id}`, gained: 10, stars: 100, topics: [], language: null }) as unknown as RepoCardData;

describe("migration 0003 (moderation)", () => {
  it("creates repo_blocklist (seeded with VIctory-NVIDIA), dispatch_log and the spam evidence columns", async () => {
    const d = db();
    const rows = await d.all<{ full_name: string; repo_id: number; action: string }>("SELECT full_name, repo_id, action FROM repo_blocklist");
    expect(rows).toEqual([{ full_name: "trustno1-coder/victory-nvidia", repo_id: 1472451283, action: "hide" }]);
    await d.run("INSERT INTO dispatch_log (ts, workflow, action, detail) VALUES (?, 'hourly.yml', 'dispatched', 'x')", [NOW.toISOString()]);
    await expect(d.run("INSERT INTO dispatch_log (ts, workflow, action) VALUES (?, 'x', 'weird')", [NOW.toISOString()])).rejects.toThrow();
    await expect(block(d, "a/b", null, "maybe")).rejects.toThrow();
    const cols = (await d.all<{ name: string }>("PRAGMA table_info(repos)")).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["spam_score", "spam_reasons"]));
  });
});

describe("visibility (spam + blocklist) in public queries", () => {
  it("hides blocklisted repos by name or by id, and spam unless allowed", async () => {
    const d = db();
    for (const id of [1, 2, 3, 4, 5]) await addRepo(d, id);
    await d.run("UPDATE repos SET is_spam = 1 WHERE id IN (4, 5)");
    await block(d, "o1/r1", null); // by name
    await block(d, "renamed/away", 2); // by id (renamed since)
    await block(d, "o5/r5", 5, "allow"); // false positive kept visible

    const visible = (await listPageCandidates(d)).map((r) => r.id).sort();
    expect(visible).toEqual([3, 5]);
    expect(await countPublishedRepos(d)).toBe(2);
    expect((await listPublishedRepos(d, 10)).map((r) => r.id).sort()).toEqual([3, 5]);

    const hidden = await listHidden(d);
    expect([...hidden.ids].sort()).toEqual([1, 1472451283, 2, 4].sort());
    expect(hidden.names.has("renamed/away")).toBe(true);
    expect(hidden.names.has("trustno1-coder/victory-nvidia")).toBe(true);
    expect(hidden.ids.has(5)).toBe(false);

    const mod = await listModeration(d);
    expect(isHidden(mod.hidden, { id: 99, owner: "O1", name: "R1" })).toBe(true); // case-insensitive
    expect(isHidden(mod.allowed, { id: 5 })).toBe(true);
  });
});

describe("spam review band (score 4–5) on the site", () => {
  it("keeps scores 4 and 5 off the site unless allowed; unscored and 3 stay", async () => {
    const d = db();
    for (const [id, score] of [[1, null], [2, 3], [3, 4], [4, 5], [5, 5]] as const) await addRepo(d, id, { spam_score: score });
    await block(d, "o5/r5", 5, "allow");

    expect((await listPageCandidates(d)).map((r) => r.id).sort()).toEqual([1, 2, 5]);
    expect((await listPublishedRepos(d, 10)).map((r) => r.id).sort()).toEqual([1, 2, 5]);
    expect(await countPublishedRepos(d)).toBe(3);
    const hidden = await listHidden(d);
    expect(hidden.ids.has(3) && hidden.ids.has(4)).toBe(true);
    expect(hidden.names.has("o3/r3")).toBe(true);
    for (const id of [1, 2, 5]) expect(hidden.ids.has(id)).toBe(false);
  });

  it("the jobs still see the review band (VISIBLE_REPO_SQL is unchanged)", async () => {
    const d = db();
    await addRepo(d, 1, { spam_score: 4 });
    expect(await d.all(`SELECT id FROM repos WHERE ${VISIBLE_REPO_SQL}`)).toEqual([{ id: 1 }]);
    expect(await d.all(`SELECT id FROM repos WHERE ${ON_SITE_REPO_SQL}`)).toEqual([]);
  });
});

describe("filterHidden (build snapshot)", () => {
  const h = hiddenSet([{ id: 2, full_name: null }, { id: null, full_name: "o9/r9" }]);

  it("drops hidden repos from lists and digests and renumbers ranks", () => {
    const rankings = [{ listType: "trending", period: "today", language: "all", items: [card(1, 1), card(2, 2), card(3, 3), card(9, 4)], source: "x", computedAt: "t" }] as Ranking[];
    const digests = [{ id: "w", kind: "weekly", periodKey: "2026-W47", title: "t", intro: null, items: [card(2, 1), card(1, 2)], publishedAt: "t" }] as Digest[];
    const out = filterHidden({ rankings, digests, dailyExports: [] }, h);
    expect(out.rankings[0].items.map((i) => [i.id, i.rank])).toEqual([[1, 1], [3, 2]]);
    expect(out.digests[0].items.map((i) => [i.id, i.rank])).toEqual([[1, 1]]);
    expect(out.removed).toBe(2);
  });

  it("drops hidden repos from the daily exports per period", () => {
    const dailyExports = [
      {
        date: "2026-11-28",
        rows: [
          { period: "today", rank: 1, repoId: 2, gained: 9 },
          { period: "today", rank: 2, repoId: 1, gained: 5 },
          { period: "week", rank: 1, repoId: 1, gained: 50 },
        ],
      },
    ];
    const out = filterHidden({ rankings: [], digests: [], dailyExports }, h);
    expect(out.dailyExports[0].rows).toEqual([
      { period: "today", rank: 1, repoId: 1, gained: 5 },
      { period: "week", rank: 1, repoId: 1, gained: 50 },
    ]);
  });

  it("returns the same objects when nothing is hidden", () => {
    const rankings = [{ listType: "trending", period: "today", language: "all", items: [card(1, 1)], source: "x", computedAt: "t" }] as Ranking[];
    expect(filterHidden({ rankings, digests: [], dailyExports: [] }, h).rankings[0]).toBe(rankings[0]);
  });

  it("emits /hidden.json for the 404 page", async () => {
    const out = mkdtempSync(join(tmpdir(), "gr-hidden-"));
    try {
      await emitStatic(buildSite({ ...EMPTY_SNAPSHOT, hiddenHashes: [hiddenHash("evil/lure")] }), { og: false, out });
      expect(JSON.parse(readFileSync(join(out, "hidden.json"), "utf8"))).toEqual({ h: [hiddenHash("evil/lure")] });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("publishes hashes, not names", () => {
    const hashes = hiddenHashes(hiddenSet([{ id: 1, full_name: "Evil/Lure" }]));
    expect(hashes).toEqual([hiddenHash("evil/lure")]);
    expect(hashes[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(hashes)).not.toContain("evil");
  });
});

describe("hide / allow / unhide CLI arguments", () => {
  it("normalises repo references", () => {
    expect(normalizeRepoRef("trustno1-coder/VIctory-NVIDIA")).toBe("trustno1-coder/victory-nvidia");
    expect(normalizeRepoRef("https://github.com/Owner/Name")).toBe("owner/name");
    expect(normalizeRepoRef("https://github.com/owner/name.git")).toBe("owner/name");
    expect(normalizeRepoRef("github.com/owner/name/releases/tag/v1")).toBe("owner/name");
    expect(normalizeRepoRef(" owner/name ")).toBe("owner/name");
    for (const bad of ["", "owner", "owner/", "/name", "https://gitlab.com/a/b", "a b/c", "owner/.."]) expect(normalizeRepoRef(bad)).toBeNull();
  });

  it("parses commands", () => {
    expect(parseModerationArgs(["hide", "https://github.com/A/B", "--reason", "malware lure"])).toEqual({ action: "hide", repo: "a/b", reason: "malware lure" });
    expect(parseModerationArgs(["allow", "a/b", "--reason=false positive"])).toEqual({ action: "allow", repo: "a/b", reason: "false positive" });
    expect(parseModerationArgs(["hide", "a/b", "--reason", ""])).toMatchObject({ reason: "hidden by hand" });
    expect(parseModerationArgs(["unhide", "a/b"])).toEqual({ action: "unhide", repo: "a/b" });
    expect(parseModerationArgs(["list"])).toEqual({ action: "list" });
    expect(() => parseModerationArgs(["delete", "a/b"])).toThrow(/usage/);
    expect(() => parseModerationArgs(["hide", "not a repo"])).toThrow(/not a GitHub repo/);
  });
});

describe("spam verdicts from the hourly rank job", () => {
  const verdict = (level: "ok" | "review" | "hide", score: number) => ({
    isSpam: level === "hide",
    level,
    score,
    reasons: [`+${score} test`],
    ratio: 0,
    sampled: 0,
    checkedAt: NOW.toISOString(),
  });

  it("writes changed verdicts onto existing rows only", async () => {
    const d = db();
    await syncRepos(d, [1, 2, 3].map((id) => ({ meta: meta(id), gains: { today: 1, week: 1, month: 1 } })), NOW);
    const n = await syncSpamVerdicts(d, [
      { ...meta(1), spam: verdict("hide", 9) },
      { ...meta(2), spam: verdict("ok", 0) },
      { ...meta(4), spam: verdict("hide", 7) }, // not in D1: inserted by syncRepos instead
    ]);
    expect(n).toBe(2); // repo 2: score 0 + reasons differ from NULL
    const rows = await d.all<{ id: number; is_spam: number; spam_score: number | null; spam_reasons: string | null }>(
      "SELECT id, is_spam, spam_score, spam_reasons FROM repos ORDER BY id",
    );
    expect(rows[0]).toEqual({ id: 1, is_spam: 1, spam_score: 9, spam_reasons: '["+9 test"]' });
    expect(rows[2]).toMatchObject({ id: 3, is_spam: 0, spam_score: null });
    expect(await listPageCandidates(d).then((r) => r.map((x) => x.id))).not.toContain(1);
    // A re-check with the same verdict writes nothing.
    expect(await syncSpamVerdicts(d, [{ ...meta(1), spam: { ...verdict("hide", 9), checkedAt: "2026-11-24T00:00:00Z" } }])).toBe(0);
  });

  it("checks the best-ranked repos of the all-language lists first", () => {
    const lists = [
      { listType: "trending", period: "today", language: "all", items: [card(5, 1), card(6, 2), card(7, 150)] },
      { listType: "trending", period: "week", language: "all", items: [card(6, 1), card(8, 3)] },
      { listType: "trending", period: "today", language: "rust", items: [card(9, 1)] },
    ] as Parameters<typeof topRankedIds>[0];
    expect(topRankedIds(lists, 100)).toEqual([5, 6, 8]);
  });
});
