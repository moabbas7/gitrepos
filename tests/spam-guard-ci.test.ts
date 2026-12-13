/**
 * Regression tests for the spam guard going silent in CI (Dec 2026): GraphQL errors were dropped,
 * so 0 verdicts were stored for two weeks while lures sat at the top of the lists.
 */
import { describe, expect, it, vi } from "vitest";
import { GitHub } from "../jobs/lib/github";
import { isLureRelease, verdictFromSignals } from "../jobs/lib/spam";
import { runSpamCheck, spamSummary } from "../jobs/lib/spam-check";
import type { MetaCache } from "../jobs/lib/types";
import { NOW } from "./helpers";
import { daysAgo, signals } from "./spam-signals";

function rawRepo(id: number) {
  return {
    databaseId: id,
    name: `r${id}`,
    description: "A tool",
    stargazerCount: 100,
    createdAt: "2026-01-01T00:00:00Z",
    diskUsage: 1000,
    repositoryTopics: { nodes: [] },
    owner: { __typename: "User", createdAt: "2020-01-01T00:00:00Z", repositories: { totalCount: 20 } },
    releases: { nodes: [] },
    forks: { nodes: [] },
    stargazers: { edges: [] },
  };
}

const rl = { cost: 1, remaining: 4000, resetAt: new Date().toISOString() };

describe("spam signals: GraphQL errors are surfaced and retried", () => {
  it("retries repos that came back null with errors using the reduced query, and records the error", async () => {
    const calls: boolean[] = [];
    const fetchImpl = vi.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body)) as { query: string; variables: Record<string, string> };
      const full = body.query.includes("stargazers(");
      calls.push(full);
      const n = Object.keys(body.variables).length / 2;
      const data: Record<string, unknown> = { rateLimit: rl };
      for (let j = 0; j < n; j++) data[`s${j}`] = full ? null : rawRepo(Number(body.variables[`n${j}`].slice(1)));
      const errors = full ? [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] : undefined;
      return new Response(JSON.stringify({ data, errors }), { status: 200 });
    });
    const gh = new GitHub({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, log: () => {} });
    const out = await gh.spamSignals([
      { id: 1, fullName: "o/r1" },
      { id: 2, fullName: "o/r2" },
    ]);
    expect(out.size).toBe(2); // both scored via the reduced query
    expect(calls).toEqual([true, false, false]);
    expect(gh.spamErrors[0]).toContain("Resource not accessible by integration");
    // No fork/stargazer data in the reduced result: those signals are simply absent.
    expect(out.get(1)!.forkOwners).toEqual([]);
    expect(out.get(1)!.stargazers).toEqual([]);
  });

  it("doesn't retry a repo that is simply gone (null without an error)", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: { rateLimit: rl, s0: null } }), { status: 200 }));
    const gh = new GitHub({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, log: () => {} });
    const out = await gh.spamSignals([{ id: 1, fullName: "o/gone" }]);
    expect(out.size).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(gh.spamErrors).toEqual([]);
  });

  it("retries an empty/unparsable GraphQL body instead of crashing the run", async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () =>
      n++ === 0 ? new Response("", { status: 200 }) : new Response(JSON.stringify({ data: { rateLimit: rl, s0: rawRepo(7) } }), { status: 200 }),
    );
    const gh = new GitHub({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, log: () => {} });
    const out = await gh.spamSignals([{ id: 7, fullName: "o/r7" }]);
    expect(out.size).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("runSpamCheck reports missing verdicts loudly in the run summary", async () => {
    const fetchImpl = vi.fn(async (_u: string, init?: RequestInit) => {
      const vars = JSON.parse(String(init!.body)).variables as Record<string, string>;
      const data: Record<string, unknown> = { rateLimit: rl };
      for (let j = 0; j < Object.keys(vars).length / 2; j++) data[`s${j}`] = null;
      return new Response(JSON.stringify({ data, errors: [{ message: "Something went wrong" }] }), { status: 200 });
    });
    const gh = new GitHub({ token: "t", fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {}, log: () => {} });
    const cache = { 1: { id: 1, owner: "o", name: "r1" } } as unknown as MetaCache;
    const r = await runSpamCheck(gh, cache, [1], NOW);
    expect(r.checked).toBe(0);
    expect(r.requested).toBe(1);
    const md = spamSummary("rank", r);
    expect(md).toContain("Spam guard problem");
    expect(md).toContain("0 of 1 repos got a verdict");
    expect(md).toContain("Something went wrong");
  });
});

describe("spam score: checksum sidecars don't hide an executables-only release", () => {
  it("counts Setup.exe + zip + SHA256SUMS.txt as executables-only", () => {
    expect(isLureRelease(["VODKA-Setup.exe", "vodka-win64.zip", "SHA256SUMS.txt"])).toBe(true);
    expect(isLureRelease(["app.exe", "app.exe.sha256", "app.exe.asc"])).toBe(true);
    expect(isLureRelease(["checksums.txt"])).toBe(false); // nothing but sidecars
    expect(isLureRelease(["app.exe", "README.md"])).toBe(false); // a real non-executable asset
    expect(isLureRelease(["tool-linux-x64.tar.gz", "SHA256SUMS"])).toBe(false);
  });

  it("scores the skuza-oss/vodka pattern in the review band (it scored 2 before the fix)", () => {
    const releases = [0, 0.5, 1].map((d) => ({ createdAt: daysAgo(d), assets: ["VODKA-Setup.exe", "vodka-win64.zip", "SHA256SUMS.txt"] }));
    const v = verdictFromSignals(
      signals({
        name: "vodka",
        description: "high-performance Windows D3D12 Xbox Series compatibility layer and desktop launcher",
        topics: [],
        stars: 6900,
        createdAt: daysAgo(7),
        ownerCreatedAt: daysAgo(57),
        ownerRepos: 4,
        diskUsageKb: 21053,
        releases,
      }),
      NOW,
    );
    expect(v.score).toBeGreaterThanOrEqual(4);
  });
});
