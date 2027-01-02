/** The teaser's length corrects itself, and a teaser that can't be fixed never holds up the video. */
import { describe, expect, it } from "vitest";
import channelsJson from "@/config/channels.json";
import { parseChannelsConfig } from "@/lib/channels/config";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { LONGFORM } from "@/lib/longform/config";
import { scriptErrors, type Script } from "@/lib/longform/script";
import { claimVideo, getVideo, teasersOf, updateVideo } from "@/lib/longform/store";
import { skipTeasers } from "@/lib/longform/teaser";
import { fitTeaser, TEASER_EXTRA, TEASER_TRIES, teaserStep } from "@/lib/longform/teaser-fit";
import { voiceInput, type Timings } from "@/lib/longform/timeline";
import { AT, makeScript, SUNDAY } from "./longform-fixture";

/** The voice's output for these lines, `total` seconds in all. */
const voiced = (n: number, total: number): Timings => ({ total, speed: 0.88, lines: Array.from({ length: n }, (_, i) => ({ start: (i * total) / n, end: ((i + 1) * total) / n - 0.1 })) });
const teaserTrack = (s: Script) => voiceInput(s, LONGFORM).tracks[1];

describe("teaser length", () => {
  it("28 s: the next tool is added after the others, and the script still passes its checks", async () => {
    const s = await makeScript();
    expect(s.teaser.map((l) => l.show)).toEqual(["title", "repo", "repo", "repo", "cta"]);
    const step = teaserStep(s, voiced(s.teaser.length, 28), teaserTrack(s), 0);
    expect(step.kind).toBe("again");
    if (step.kind !== "again") return;
    expect(step.note).toContain("28 s (30–45 allowed)");
    expect(step.note).toContain("try 1 of 3");
    expect(step.lines.length).toBe(s.teaser.length + 1);
    expect(step.lines[4]).toEqual({ text: `Four. ${s.repos[3].name}: ${s.repos[3].short}.`, show: "repo" });
    expect(step.lines.at(-1)).toEqual(s.teaser.at(-1));
    const next = { ...s, teaser: step.lines };
    expect(scriptErrors(next, LONGFORM, AT)).toEqual([]);
    // Voiced again: 32 s is fine.
    expect(teaserStep(next, voiced(next.teaser.length, 32), teaserTrack(next), 1)).toEqual({ kind: "ok" });
  });

  it("when every tool is in, where to watch is the last line added", async () => {
    const s = await makeScript();
    const all = { ...s, teaser: [s.teaser[0], ...s.repos.map((r, i) => ({ text: `${i}. ${r.name}: ${r.short}.`, show: "repo" as const })), s.teaser.at(-1)!] };
    expect(fitTeaser(all, 28)?.lines.at(-1)).toEqual({ text: TEASER_EXTRA, show: "cta" });
  });

  it("47 s: the lowest-ranked tool is dropped", async () => {
    const s = await makeScript();
    const step = teaserStep(s, voiced(s.teaser.length, 47), teaserTrack(s), 0);
    expect(step.kind).toBe("again");
    if (step.kind !== "again") return;
    expect(step.lines).toEqual([s.teaser[0], s.teaser[1], s.teaser[2], s.teaser[4]]);
    expect(step.note).toContain(`dropped ${s.repos[2].name}`);
  });

  it("unfixable: after 3 tries, or with nothing left to change, the teaser is left out", async () => {
    const s = await makeScript();
    const after = teaserStep(s, voiced(s.teaser.length, 28), teaserTrack(s), TEASER_TRIES);
    expect(after).toMatchObject({ kind: "skip" });
    expect(after.kind === "skip" && after.reason).toContain("after 3 tries: teaser is 28 s (30–45 allowed)");
    const one = { ...s, teaser: [s.teaser[0], s.teaser[1], s.teaser[4]] };
    expect(fitTeaser(one, 60)).toBeNull();
    expect(teaserStep(one, voiced(3, 60), teaserTrack(one), 0)).toMatchObject({ kind: "skip", reason: expect.stringContaining("no line left") });
    // Not a length problem: nothing to add or drop.
    const broken = { ...voiced(s.teaser.length, 35), lines: voiced(s.teaser.length - 1, 35).lines };
    expect(teaserStep(s, broken, teaserTrack(s), 0)).toMatchObject({ kind: "skip" });
  });

  it("unfixable: the video is still uploaded, the teaser shows as SKIPPED on /health and in the alerts, once", async () => {
    const db = sqliteDb();
    applyMigrations(db);
    const s = await makeScript();
    const row = { id: `longform-${SUNDAY}`, week: SUNDAY, mode: "live" as const };
    const lines: string[] = [];
    const channels = parseChannelsConfig({ ...channelsJson, tiktok: { ...channelsJson.tiktok, mode: "live", id: null } });
    const d = { db, now: () => AT, cfg: LONGFORM, channels, report: (l: string) => lines.push(l) };
    await skipTeasers(d, row, s, "the teaser voiceover is not right after 3 tries: teaser is 28 s (30–45 allowed)", "gitrepos");
    await skipTeasers(d, row, s, "again", "gitrepos");
    const rows = await teasersOf(db, row.id);
    expect(rows.map((r) => [r.channel, r.status, r.asset_id])).toEqual([["instagram", "SKIPPED", null], ["tiktok", "SKIPPED", null]]);
    expect(rows[0].note).toContain("the video went out without it: the teaser voiceover is not right after 3 tries");
    expect(lines).toHaveLength(2);
    // Not live: no rows.
    await skipTeasers(d, { ...row, id: "private-test", mode: "private" }, s, "x", "gitrepos");
    expect(await teasersOf(db, "private-test")).toEqual([]);
  });

  it("the stored script of a week whose render failed on the teaser is used again by the next try", async () => {
    const db = sqliteDb();
    applyMigrations(db);
    const s = await makeScript();
    const key = { id: `longform-${SUNDAY}`, mode: "live" as const, week: SUNDAY, publishAt: new Date(`${SUNDAY}T17:00:00Z`) };
    const row = (await claimVideo(db, key, AT))!;
    await updateVideo(db, row, { family: s.family, variant: s.variant, script: JSON.stringify(s), title: s.title }, AT);
    await updateVideo(db, key, { status: "FAILED", note: "the voiceover is not right: teaser is 28 s (30–45 allowed)" }, AT, "WORKING");
    const again = await claimVideo(db, key, new Date(AT.getTime() + 60 * 60_000));
    expect(again?.status).toBe("WORKING");
    const stored = JSON.parse((await getVideo(db, key.id, "live"))!.script!) as Script;
    expect(stored.variant).toBe(s.variant);
    expect(scriptErrors(stored, LONGFORM, AT)).toEqual([]);
  });
});
