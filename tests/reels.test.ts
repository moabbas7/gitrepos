import { generateKeyPairSync, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import { REELS, reelsDecision, type RunInfo } from "../cron/src/plan";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import { ReelBuffer, reelPostInput, type BufferPost, type ReelBufferLike, type ReelChannel } from "@/lib/reels/buffer-video";
import { parseReelsConfig, slotByName, slotNow, slotsOn, type ReelsConfig } from "@/lib/reels/config";
import { downloadLog, downloadReel, FOLDER_MIME, jwtAssertion, parseServiceAccountKey, XLSX_MIME, type DriveFile, type DriveLike } from "@/lib/reels/drive";
import { getRow, sha256, slotRows } from "@/lib/reels/journal";
import { inspectMp4 } from "@/lib/reels/mp4";
import { clearSecrets, redact, registerSecret } from "@/lib/reels/redact";
import { captionTitle, HEADERS, LogError, parseLog, selectReel, type LogRow } from "@/lib/reels/rows";
import { reelsPublicationCheck, runReels, type ReelsDeps } from "@/lib/reels/run";
import { cutoffAt, dueAt, inWindow, lastTickBeforeCutoff, ukDate } from "@/lib/reels/time";
import { readSheet } from "@/lib/reels/xlsx";
import { buildLatest, reelLatestId } from "@/lib/site-data/latest";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A zip with the given files (deflated, or stored when `store`). */
function zip(files: Record<string, string>, store = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, "utf8");
    const data = store ? raw : deflateRawSync(raw);
    const n = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const col = (i: number) => String.fromCharCode(65 + i);

/** An .xlsx whose `reels` sheet holds these rows; strings go to sharedStrings, numbers stay numbers. */
function xlsx(rows: (string | number)[][], opts: { sheet?: string; inline?: boolean } = {}): Buffer {
  const shared: string[] = [];
  const sheetRows = rows
    .map((r, ri) => {
      const cells = r
        .map((v, ci) => {
          if (v === "") return "";
          const ref = `${col(ci)}${ri + 1}`;
          if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
          if (opts.inline) return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
          shared.push(v);
          return `<c r="${ref}" t="s"><v>${shared.length - 1}</v></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  return zip({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr/><sheets><sheet name="Other" sheetId="1" r:id="rId9"/><sheet name="${opts.sheet ?? "reels"}" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId9" Target="worksheets/sheet9.xml"/><Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst>${shared.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet2.xml": `<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
    "xl/worksheets/sheet9.xml": `<worksheet><sheetData/></worksheet>`,
  });
}

/** Minimal MP4: ftyp, moov with a video and (optionally) an audio track, mdat. */
function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, "latin1");
  return Buffer.concat([h, body]);
}
function trak(handler: string, codec: string, w = 0, h = 0): Buffer {
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(w * 65536, 76);
  tkhd.writeUInt32BE(h * 65536, 80);
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(1000, 12);
  mdhd.writeUInt32BE(15_500, 16);
  const hdlr = Buffer.alloc(24);
  hdlr.write(handler, 8, "latin1");
  const stsd = Buffer.alloc(24);
  stsd.writeUInt32BE(1, 4);
  stsd.writeUInt32BE(16, 8);
  stsd.write(codec, 12, "latin1");
  return box("trak", box("tkhd", tkhd), box("mdia", box("mdhd", mdhd), box("hdlr", hdlr), box("minf", box("stbl", box("stsd", stsd)))));
}
function mp4(opts: { w?: number; h?: number; codec?: string; audio?: boolean } = {}): Buffer {
  const tracks = [trak("vide", opts.codec ?? "avc1", opts.w ?? 1080, opts.h ?? 1920), ...(opts.audio === false ? [] : [trak("soun", "mp4a")])];
  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", ...tracks), box("mdat", Buffer.alloc(64))]);
}

const CAPTION = "The diagram nobody drew: Floorplan maps your codebase.\n\nComment LINK for the repo.\n\n#opensource #github";
const URL = "https://github.com/acme/floorplan";

function logRow(over: Partial<Record<(typeof HEADERS)[number], string | number>> = {}): (string | number)[] {
  const base: Record<string, string | number> = {
    folder: "gitrepos_insta_001",
    status: "READY",
    date_uk: "2026-12-15",
    slot: "evening",
    ready_at_utc: "2026-12-15T19:10:00Z",
    video_file: "reel.mp4",
    caption_file: "caption.txt",
    link_file: "link.txt",
    caption: CAPTION,
    repo_url: URL,
    comment_keyword: "LINK",
    ...over,
  };
  return HEADERS.map((h) => base[h] ?? "");
}
const FIXTURE = logRow({ folder: "gitrepos_insta_000", status: "TEST", date_uk: "2026-12-01", slot: "test" });
const rowsOf = (...r: (string | number)[][]) => parseLog([[...HEADERS], ...r].map((x) => x.map(String)));

// ---------------------------------------------------------------------------
// xlsx + rows
// ---------------------------------------------------------------------------

describe("xlsx reader", () => {
  it("reads the named sheet: shared and inline strings, numbers, gaps, escapes", () => {
    const cap = "Line one\r\nLine two & <three>";
    for (const inline of [false, true]) {
      const s = readSheet(xlsx([[...HEADERS], logRow({ caption: cap, date_uk: 46371, notes: "" })], { inline }), "reels");
      const rows = parseLog(s.rows, s.date1904);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ folder: "gitrepos_insta_001", caption: cap, date_uk: "2026-12-15", rowNumber: 2 });
    }
    // Excel's _x000D_ escape for a carriage return
    const z = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="reels" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="/xl/worksheets/s.xml"/></Relationships>`,
      "xl/worksheets/s.xml": `<worksheet><sheetData><row r="2"><c r="C2" t="inlineStr"><is><r><t>a_x000D_</t></r><r><t>b</t></r></is></c></row></sheetData></worksheet>`,
    }, true);
    expect(readSheet(z, "reels").rows).toEqual([[], ["", "", "a\rb"]]);
  });

  it("fails clearly on a missing sheet or a non-zip file", () => {
    expect(() => readSheet(xlsx([["a"]]), "nope")).toThrow(/no worksheet named "nope"/);
    expect(() => readSheet(Buffer.from("not a zip at all, definitely not"), "reels")).toThrow(/not a zip/);
  });
});

describe("log rows", () => {
  it("requires the agreed headers in order", () => {
    expect(() => parseLog([[...HEADERS].reverse()])).toThrow(LogError);
    expect(parseLog([[...HEADERS, "", ""]])).toEqual([]);
  });

  it("picks only today's READY row for the slot; TEST fixture and other dates are ignored", () => {
    const rows = rowsOf(
      FIXTURE,
      logRow({ folder: "gitrepos_insta_000", status: "READY" }), // fixture even if READY
      logRow({ folder: "gitrepos_insta_001", date_uk: "2026-12-14" }), // yesterday
      logRow({ folder: "gitrepos_insta_002", status: "DRAFT" }),
      logRow({ folder: "gitrepos_insta_003", slot: "morning" }),
      logRow({ folder: "gitrepos_insta_004" }),
    );
    const s = selectReel(rows, { dateUk: "2026-12-15", slot: "evening" });
    expect(s).toMatchObject({ kind: "found", row: { folder: "gitrepos_insta_004" } });
    expect(selectReel(rows, { dateUk: "2026-12-16", slot: "evening" }).kind).toBe("none");
    expect(selectReel(rowsOf(FIXTURE), { dateUk: "2026-12-01", slot: "test" as "evening" }).kind).toBe("none");
  });

  it("stops on duplicate rows and malformed READY rows", () => {
    const dupSlot = rowsOf(logRow({ folder: "gitrepos_insta_004" }), logRow({ folder: "gitrepos_insta_005" }));
    expect(selectReel(dupSlot, { dateUk: "2026-12-15", slot: "evening" })).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/duplicate READY/) });
    const dupFolder = rowsOf(logRow({ folder: "gitrepos_insta_004" }), logRow({ folder: "gitrepos_insta_004", status: "DRAFT", date_uk: "2026-12-16" }));
    expect(selectReel(dupFolder, { dateUk: "2026-12-15", slot: "evening" })).toMatchObject({ kind: "blocked", reason: expect.stringMatching(/appears in 2 rows/) });
    const bad = rowsOf(logRow({ repo_url: "https://gitlab.com/a/b", video_file: "../x.mp4" }));
    expect(selectReel(bad, { dateUk: "2026-12-15", slot: "evening" })).toMatchObject({ kind: "blocked", folder: "gitrepos_insta_001", reason: expect.stringMatching(/repo_url.*|video_file/) });
  });

  it("takes the caption hook as the title", () => {
    expect(captionTitle(CAPTION)).toBe("The diagram nobody drew");
    expect(captionTitle("No colon here")).toBe("No colon here");
  });
});

describe("mp4 check", () => {
  it("accepts 1080×1920 H.264 + AAC and rejects anything else", () => {
    expect(inspectMp4(mp4())).toMatchObject({ width: 1080, height: 1920, videoCodec: "avc1", audioCodec: "mp4a", durationSec: 15.5 });
    expect(() => inspectMp4(mp4({ w: 1920, h: 1080 }))).toThrow(/not 1080×1920/);
    expect(() => inspectMp4(mp4({ codec: "hvc1" }))).toThrow(/not H.264/);
    expect(() => inspectMp4(mp4({ audio: false }))).toThrow(/no audio/);
    expect(() => inspectMp4(Buffer.from("<html>not a video</html>"))).toThrow();
  });
});

// ---------------------------------------------------------------------------
// time + config
// ---------------------------------------------------------------------------

/** Fixture config (never the real file's mode): both slots as in config/reels.json. */
const RAW_CFG = {
  mode: "dry-run",
  channel: { id: "6b1ebae4ce80d47a499e1423", service: "instagram" },
  slots: [
    { slot: "evening", days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], time: "20:42", readyBy: "20:25", window: { start: "19:30", cutoff: "20:25" } },
    { slot: "morning", days: ["Tue", "Thu", "Sat", "Sun"], time: "06:21", readyBy: "04:00", window: { start: "04:05", cutoff: "06:05" } },
  ],
  draftFolder: null,
};
const CFG: ReelsConfig = parseReelsConfig(RAW_CFG);
const EVENING = slotByName(CFG, "evening")!;
const MORNING = slotByName(CFG, "morning")!;
const DAYNUM: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

describe("timing (UK, GMT and BST)", () => {
  it("publishes at 20:42 UK on the row's date", () => {
    expect(dueAt("2026-12-15", EVENING).toISOString()).toBe("2026-12-15T20:42:00.000Z");
    expect(dueAt("2026-07-15", EVENING).toISOString()).toBe("2026-07-15T19:42:00.000Z");
    expect(cutoffAt("2027-03-28", EVENING).toISOString()).toBe("2027-03-28T19:25:00.000Z"); // first BST day
  });

  it("window is 19:30–20:25 UK; 20:20 is the last tick before the cutoff", () => {
    expect(inWindow(new Date("2026-12-15T19:29:00Z"), EVENING)).toBe(false);
    expect(inWindow(new Date("2026-12-15T19:30:00Z"), EVENING)).toBe(true);
    expect(inWindow(new Date("2026-12-15T20:25:00Z"), EVENING)).toBe(false);
    expect(inWindow(new Date("2026-07-15T18:30:00Z"), EVENING)).toBe(true);
    expect(lastTickBeforeCutoff(new Date("2026-12-15T20:10:00Z"), EVENING)).toBe(false);
    expect(lastTickBeforeCutoff(new Date("2026-12-15T20:20:00Z"), EVENING)).toBe(true);
    expect(ukDate(new Date("2026-07-15T23:30:00Z"))).toBe("2026-07-16");
  });

  it("morning: 04:05–06:05 UK pickup, 06:21 publish, only Tue/Thu/Sat/Sun", () => {
    expect(dueAt("2026-12-15", MORNING).toISOString()).toBe("2026-12-15T06:21:00.000Z");
    expect(dueAt("2026-07-14", MORNING).toISOString()).toBe("2026-07-14T05:21:00.000Z");
    expect(slotNow(CFG, new Date("2026-12-15T04:04:00Z"))).toBeNull(); // Tue, before the window
    expect(slotNow(CFG, new Date("2026-12-15T04:05:00Z"))?.slot).toBe("morning");
    expect(slotNow(CFG, new Date("2026-12-15T06:15:00Z"))?.slot).toBe("morning"); // grace after the cutoff
    expect(slotNow(CFG, new Date("2026-12-16T05:00:00Z"))).toBeNull(); // Wed: carousel day, no morning reel
    expect(slotNow(CFG, new Date("2026-12-16T19:45:00Z"))?.slot).toBe("evening");
    expect(slotsOn(CFG, "2026-12-14").map((s) => s.slot)).toEqual(["evening"]); // Mon
    expect(slotsOn(CFG, "2026-12-19").map((s) => s.slot)).toEqual(["morning", "evening"]); // Sat
    expect(lastTickBeforeCutoff(new Date("2026-12-15T05:55:00Z"), MORNING)).toBe(true);
  });
});

describe("config/reels.json", () => {
  it("parses slots in time order", () => {
    expect(CFG.slots.map((s) => s.slot)).toEqual(["morning", "evening"]);
    expect(CFG.channel).toEqual({ id: "6b1ebae4ce80d47a499e1423", service: "instagram" });
    expect(CFG.draftFolder).toBeNull();
  });

  it("the real config's slots (not its mode) are in step with the cron Worker", () => {
    const real = parseReelsConfig(JSON.parse(readFileSync("config/reels.json", "utf8")));
    expect(real.channel).toEqual({ id: "6b1ebae4ce80d47a499e1423", service: "instagram" });
    expect(readFileSync("cron/src/index.ts", "utf8")).toContain("reelsConfig.channel.id");
    const plain = (x: readonly { slot: string; days: readonly (string | number)[]; time: string; readyBy: string; window: { start: string; cutoff: string } }[]) =>
      x.map((s) => ({ slot: s.slot, days: s.days.map((d) => (typeof d === "number" ? d : DAYNUM[d])).sort(), time: s.time, readyBy: s.readyBy, window: { ...s.window } })).sort((a, b) => a.time.localeCompare(b.time));
    expect(plain(REELS.slots)).toEqual(plain(real.slots));
    expect(plain(CFG.slots)).toEqual(plain(real.slots));
    expect(slotByName(real, "evening")).toMatchObject({ time: "20:42", readyBy: "20:25", window: { start: "19:30", cutoff: "20:25" } });
    expect(slotByName(real, "morning")).toMatchObject({ days: ["Tue", "Thu", "Sat", "Sun"], time: "06:21", readyBy: "04:00", window: { start: "04:05", cutoff: "06:05" } });
  });

  it("rejects unknown modes, bad times, bad days and overlapping slots", () => {
    const evening = RAW_CFG.slots[0];
    expect(() => parseReelsConfig({ ...RAW_CFG, mode: "publish" })).toThrow(/mode/);
    expect(() => parseReelsConfig({ ...RAW_CFG, slots: [{ ...evening, window: { start: "20:30", cutoff: "20:25" } }] })).toThrow(/window/);
    expect(() => parseReelsConfig({ ...RAW_CFG, slots: [{ ...evening, readyBy: "20:30" }] })).toThrow(/readyBy/);
    expect(() => parseReelsConfig({ ...RAW_CFG, slots: [{ ...evening, days: ["Monday"] }] })).toThrow(/days/);
    expect(() => parseReelsConfig({ ...RAW_CFG, slots: [evening, { ...evening }] })).toThrow(/unique/);
    expect(() => parseReelsConfig({ ...RAW_CFG, slots: [evening, { ...RAW_CFG.slots[1], time: "19:40", window: { start: "19:00", cutoff: "19:35" } }] })).toThrow(/window starts before/);
    expect(() => parseReelsConfig({ ...RAW_CFG, slots: [] })).toThrow(/slots/);
    expect(() => parseReelsConfig({ ...RAW_CFG, draftFolder: "gitrepos_insta_000" })).toThrow(/fixture/);
  });

  it("the repo holds no Drive IDs (they are Actions variables)", () => {
    const raw = readFileSync("config/reels.json", "utf8");
    expect(raw).not.toMatch(/[A-Za-z0-9_-]{28,}/);
  });
});

// ---------------------------------------------------------------------------
// Runner (fake Drive + Buffer, in-memory D1)
// ---------------------------------------------------------------------------

const CH: ReelChannel = { id: CFG.channel.id, name: "gitrepos.si", service: "instagram", type: "business", isDisconnected: false, isQueuePaused: false, organizationId: "org1" };

interface FakeBuffer extends ReelBufferLike {
  calls: string[];
  inputs: Record<string, unknown>[];
  posts: BufferPost[];
}

function fakeBuffer(over: Partial<ReelBufferLike> & { channel?: ReelChannel | null; post?: Partial<BufferPost> } = {}): FakeBuffer {
  const fb: FakeBuffer = {
    calls: [],
    inputs: [],
    posts: [],
    findChannel: async () => (fb.calls.push("findChannel"), over.channel === undefined ? CH : over.channel),
    upload: async () => (fb.calls.push("upload"), { id: "asset1", status: "processing", thumbnail: "https://cdn.example/t.jpg" }),
    waitReady: async (_o, a) => (fb.calls.push("waitReady"), { ...a, status: "ready" }),
    createPost: async (input) => {
      fb.calls.push("createPost");
      fb.inputs.push(input);
      const draft = input.saveToDraft === true;
      fb.posts.push({ id: "post1", text: String(input.text), dueAt: (input.dueAt as string) ?? null, status: draft ? "draft" : "scheduled", schedulingType: "automatic", assetIds: ["asset1"], ...over.post });
      return { kind: "created", id: "post1" };
    },
    getPost: async (id) => (fb.calls.push("getPost"), fb.posts.find((p) => p.id === id)!),
    listPosts: async (_o, _c, f) => (fb.calls.push("listPosts"), fb.posts.filter((p) => f.status.includes(p.status ?? ""))),
    ...over,
  };
  return fb;
}

function setup(opts: { mode?: ReelsDeps["mode"]; now: string; rows?: (string | number)[][]; files?: Partial<{ video: Buffer; caption: string; link: string }>; buffer?: FakeBuffer | null; cfg?: Partial<ReelsConfig> }) {
  const db = sqliteDb();
  applyMigrations(db);
  let clock = new Date(opts.now).getTime();
  const lines: string[] = [];
  const slept: number[] = [];
  const rebuilds: number[] = [];
  let rows = opts.rows ?? [FIXTURE, logRow()];
  const deps: ReelsDeps = {
    db,
    cfg: { ...CFG, ...opts.cfg },
    mode: opts.mode ?? "dry-run",
    now: () => new Date(clock),
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    drive: {
      log: async () => rowsOf(...rows),
      reel: async () => ({ video: mp4(), videoName: "reel.mp4", caption: `﻿${CAPTION.replace(/\n/g, "\r\n")}  \n`, link: `${URL}\n`, ...opts.files }),
    },
    buffer: opts.buffer === undefined ? null : opts.buffer,
    rebuild: async () => (rebuilds.push(1), { action: "dispatched", reason: "test" }),
    report: (...l) => lines.push(...l),
  };
  return { db, deps, lines, slept, rebuilds, setRows: (r: (string | number)[][]) => (rows = r), setNow: (iso: string) => (clock = new Date(iso).getTime()) };
}

const key = (folder = "gitrepos_insta_001", mode: ReelsDeps["mode"] = "live") => ({ folder, channelId: CFG.channel.id, mode });

describe("dry-run", () => {
  it("validates today's reel in the window and records DRY_RUN with zero Buffer calls", async () => {
    const spy = fakeBuffer({ findChannel: async () => { throw new Error("Buffer must not be called in dry-run"); } });
    const t = setup({ now: "2026-12-15T19:40:00Z", buffer: spy });
    const r = await runReels(t.deps);
    expect(r).toEqual({ failed: false, outcome: "DRY_RUN" });
    expect(spy.calls).toEqual([]);
    const row = await getRow(t.db, key("gitrepos_insta_001", "dry-run"));
    expect(row).toMatchObject({ status: "DRY_RUN", slotAt: "2026-12-15T20:42:00.000Z", repoUrl: URL, title: "The diagram nobody drew", captionSha256: sha256(CAPTION) });
    // Settled: the next tick does nothing.
    expect((await runReels(t.deps)).outcome).toBe("already DRY_RUN");
  });

  it("outside the window it only reports (log table, TEST ignored) and writes nothing", async () => {
    const t = setup({ now: "2026-12-15T11:00:00Z" });
    const r = await runReels(t.deps);
    expect(r.outcome).toBe("report only (ok)");
    expect(t.lines.join("\n")).toMatch(/gitrepos_insta_000 \| TEST .*test fixture, ignored/);
    expect(t.lines.join("\n")).toMatch(/report only, nothing recorded/);
    expect(await slotRows(t.db, "2026-12-15", "evening", "dry-run")).toEqual([]);
  });

  it("stops on a caption or link mismatch", async () => {
    const t = setup({ now: "2026-12-15T19:40:00Z", files: { caption: "Something else" } });
    expect(await runReels(t.deps)).toMatchObject({ failed: true, outcome: "blocked" });
    const t2 = setup({ now: "2026-12-15T19:40:00Z", files: { link: "https://github.com/other/repo" } });
    expect(await runReels(t2.deps)).toMatchObject({ failed: true });
    expect(t2.lines.join()).toMatch(/differs from the workbook repo_url/);
  });
});

describe("pickup window and cutoff", () => {
  it("no READY row: early ticks just wait; the 20:20 tick waits for 20:25 and records SKIPPED", async () => {
    const t = setup({ now: "2026-12-15T19:50:00Z", rows: [FIXTURE, logRow({ date_uk: "2026-12-14" })] });
    expect((await runReels(t.deps)).outcome).toBe("none");
    expect(await slotRows(t.db, "2026-12-15", "evening", "dry-run")).toEqual([]);
    t.setNow("2026-12-15T20:20:00Z");
    const r = await runReels(t.deps);
    expect(r.outcome).toBe("SKIPPED");
    expect(t.slept).toEqual([5 * 60_000]);
    expect(await slotRows(t.db, "2026-12-15", "evening", "dry-run")).toMatchObject([{ folder: "none:2026-12-15:evening", status: "SKIPPED" }]);
  });

  it("a reel that turns READY by the final check at the cutoff is still used", async () => {
    const t = setup({ now: "2026-12-15T20:20:00Z", rows: [FIXTURE] });
    t.deps.sleep = async (ms) => {
      t.slept.push(ms);
      t.setNow("2026-12-15T20:25:00Z");
      t.setRows([FIXTURE, logRow()]);
    };
    expect((await runReels(t.deps)).outcome).toBe("DRY_RUN");
  });

  it("a READY row first seen after the cutoff is SKIPPED, never published late", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "live", now: "2026-12-15T20:28:00Z", buffer });
    expect((await runReels(t.deps)).outcome).toBe("SKIPPED (after cutoff)");
    expect(buffer.calls.filter((c) => c !== "findChannel")).toEqual([]);
  });
});

describe("morning slot (Tue, Thu, Sat, Sun)", () => {
  const morning = (over = {}) => logRow({ folder: "gitrepos_insta_002", slot: "morning", ready_at_utc: "2026-12-15T03:50:00Z", ...over });

  it("schedules the morning reel for 06:21 UK and journals it as slot morning; the evening slot is separate", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "live", now: "2026-12-15T04:10:00Z", buffer, rows: [FIXTURE, morning(), logRow()] });
    expect(await runReels(t.deps)).toEqual({ failed: false, outcome: "SCHEDULED" });
    expect(buffer.inputs[0]).toMatchObject({ dueAt: "2026-12-15T06:21:00.000Z" });
    expect(await slotRows(t.db, "2026-12-15", "morning", "live")).toMatchObject([{ folder: "gitrepos_insta_002", status: "SCHEDULED" }]);
    expect(await slotRows(t.db, "2026-12-15", "evening", "live")).toEqual([]);
  });

  it("nothing READY by 06:05: SKIPPED at the cutoff, never posted late", async () => {
    const t = setup({ now: "2026-12-15T05:55:00Z", rows: [FIXTURE, logRow()] });
    expect((await runReels(t.deps)).outcome).toBe("SKIPPED");
    expect(t.slept).toEqual([10 * 60_000]);
    expect(await slotRows(t.db, "2026-12-15", "morning", "dry-run")).toMatchObject([{ folder: "none:2026-12-15:morning", status: "SKIPPED", note: "no READY row by the 06:05 cutoff" }]);
    const late = setup({ mode: "live", now: "2026-12-15T06:08:00Z", buffer: fakeBuffer(), rows: [FIXTURE, morning()] });
    expect((await runReels(late.deps)).outcome).toBe("SKIPPED (after cutoff)");
  });

  it("no morning slot on a carousel day: a morning row on Wednesday is only reported", async () => {
    const t = setup({ now: "2026-12-16T05:00:00Z", rows: [FIXTURE, morning({ date_uk: "2026-12-16" })] });
    expect((await runReels(t.deps)).outcome).toMatch(/^report only/);
    expect(await slotRows(t.db, "2026-12-16", "morning", "dry-run")).toEqual([]);
  });
});

describe("live", () => {
  it("schedules the reel for 20:42 UK with automatic publishing, journals it, and rebuilds /latest", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    expect(await runReels(t.deps)).toEqual({ failed: false, outcome: "SCHEDULED" });
    expect(buffer.inputs).toEqual([
      {
        channelId: CFG.channel.id,
        text: CAPTION,
        schedulingType: "automatic",
        mode: "customScheduled",
        dueAt: "2026-12-15T20:42:00.000Z",
        metadata: { instagram: { type: "reel", shouldShareToFeed: true } },
        assets: [{ video: { id: "asset1" } }],
      },
    ]);
    expect(String(buffer.inputs[0].text)).not.toContain(URL);
    expect(await getRow(t.db, key())).toMatchObject({ status: "SCHEDULED", bufferPostId: "post1", assetId: "asset1", thumbnailUrl: "https://cdn.example/t.jpg" });
    expect(t.rebuilds).toEqual([1]);
    // Next tick: settled, no second create.
    t.setNow("2026-12-15T19:50:00Z");
    expect((await runReels(t.deps)).outcome).toBe("already SCHEDULED");
    expect(buffer.calls.filter((c) => c === "createPost")).toHaveLength(1);
  });

  it("NEEDS_REVIEW when Buffer can't publish automatically (personal profile), nothing created", async () => {
    const buffer = fakeBuffer({ channel: { ...CH, type: "profile" } });
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    expect(await runReels(t.deps)).toEqual({ failed: true, outcome: "NEEDS_REVIEW" });
    expect(buffer.calls).toEqual(["findChannel"]);
    expect(await getRow(t.db, key())).toMatchObject({ status: "NEEDS_REVIEW", note: expect.stringMatching(/reminder/) });
  });

  it("NEEDS_REVIEW when the created post isn't automatic", async () => {
    const buffer = fakeBuffer({ post: { schedulingType: "notification" } });
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    expect((await runReels(t.deps)).outcome).toBe("NEEDS_REVIEW");
    expect(await getRow(t.db, key())).toMatchObject({ status: "NEEDS_REVIEW", bufferPostId: "post1" });
    expect(t.rebuilds).toEqual([]);
  });

  it("a definite refusal is FAILED and not retried", async () => {
    const buffer = fakeBuffer({ createPost: async () => ({ kind: "rejected", message: "InvalidInputError: caption too long" }) });
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    expect((await runReels(t.deps)).outcome).toBe("FAILED");
    t.setNow("2026-12-15T19:50:00Z");
    expect((await runReels(t.deps)).outcome).toBe("already FAILED");
  });

  it("an ambiguous create is reconciled from Buffer's post list (exact match only)", async () => {
    const buffer = fakeBuffer();
    buffer.createPost = async (input) => {
      buffer.calls.push("createPost");
      buffer.posts.push({ id: "post9", text: String(input.text), dueAt: String(input.dueAt), status: "scheduled", schedulingType: "automatic", assetIds: ["asset1"] });
      // A look-alike that must not match (other slot).
      buffer.posts.push({ id: "post8", text: String(input.text), dueAt: "2026-12-14T20:42:00.000Z", status: "scheduled", schedulingType: "automatic", assetIds: ["asset1"] });
      return { kind: "ambiguous", message: "no response: timeout" };
    };
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    // The fake list ignores the dueAt filter; matchingPosts must still pick only post9.
    expect((await runReels(t.deps)).outcome).toBe("reconciled");
    expect(await getRow(t.db, key())).toMatchObject({ status: "SCHEDULED", bufferPostId: "post9" });
  });

  it("an unprovable outcome stays CHECK, stops the channel and never repeats the create call", async () => {
    const buffer = fakeBuffer({ createPost: async () => (buffer.calls.push("createPost"), { kind: "ambiguous", message: "HTTP 502" }) });
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    expect(await runReels(t.deps)).toEqual({ failed: true, outcome: "CHECK" });
    const row = await getRow(t.db, key());
    expect(row).toMatchObject({ status: "CHECK", note: expect.stringMatching(/ask Mir.*wrangler d1 execute/) });
    // Next day: the channel is still stopped; nothing new is uploaded or created.
    t.setRows([FIXTURE, logRow(), logRow({ folder: "gitrepos_insta_002", date_uk: "2026-12-16" })]);
    t.setNow("2026-12-16T19:40:00Z");
    expect((await runReels(t.deps)).outcome).toBe("CHECK");
    expect(buffer.calls.filter((c) => c === "createPost")).toHaveLength(1);
    expect(buffer.calls.filter((c) => c === "upload")).toHaveLength(1);
  });

  it("marks yesterday's scheduled reel PUBLISHED once Buffer reports it sent", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    await runReels(t.deps);
    buffer.posts[0].status = "sent";
    t.setNow("2026-12-16T19:30:00Z");
    await runReels(t.deps);
    expect((await getRow(t.db, key()))!.status).toBe("PUBLISHED");
  });

  it("records Buffer's publishing error and turns the run red", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    await runReels(t.deps);
    Object.assign(buffer.posts[0], { status: "error", error: "Instagram rejected the video" });
    t.setNow("2026-12-15T21:15:00Z"); // the Worker's post-slot check run (outside the window)
    const r = await runReels(t.deps);
    expect(r.failed).toBe(true);
    expect(r.outcome).toMatch(/1 earlier reel\(s\) not published/);
    expect(await getRow(t.db, key())).toMatchObject({ status: "ERROR", note: "Buffer reports a publishing error: Instagram rejected the video" });
  });

  it("marks a reel ERROR when Buffer still hasn't sent it 30 min after its slot", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "live", now: "2026-12-15T19:40:00Z", buffer });
    await runReels(t.deps);
    const lines: string[] = [];
    // 20 min after: still scheduled is not yet a failure.
    expect(await reelsPublicationCheck(t.db, buffer, CFG.channel.id, new Date("2026-12-15T21:02:00Z"), (...l) => lines.push(...l))).toEqual({ checked: 1, problems: 0 });
    expect((await getRow(t.db, key()))!.status).toBe("SCHEDULED");
    expect(await reelsPublicationCheck(t.db, buffer, CFG.channel.id, new Date("2026-12-15T21:12:00Z"), (...l) => lines.push(...l))).toEqual({ checked: 1, problems: 1 });
    expect(await getRow(t.db, key())).toMatchObject({ status: "ERROR", note: "Buffer had not sent it 30 min after its slot (status=scheduled)" });
  });
});

describe("draft", () => {
  it("needs the approved draftFolder", async () => {
    const fixture: ReelsConfig = { ...CFG, mode: "draft", draftFolder: null };
    const t = setup({ mode: "draft", now: "2026-12-15T12:00:00Z", buffer: fakeBuffer(), cfg: fixture });
    expect(await runReels(t.deps)).toEqual({ failed: true, outcome: "no draftFolder" });
  });

  it("makes one saveToDraft post with no dueAt, verifies it, and never a second", async () => {
    const buffer = fakeBuffer();
    const t = setup({ mode: "draft", now: "2026-12-15T12:00:00Z", buffer, cfg: { draftFolder: "gitrepos_insta_001" }, rows: [FIXTURE, logRow({ date_uk: "2026-12-10" })] });
    expect(await runReels(t.deps)).toEqual({ failed: false, outcome: "DRAFTED" });
    expect(buffer.inputs).toHaveLength(1);
    expect(buffer.inputs[0]).toMatchObject({ saveToDraft: true, mode: "addToQueue", schedulingType: "automatic" });
    expect(buffer.inputs[0]).not.toHaveProperty("dueAt");
    expect(await getRow(t.db, key("gitrepos_insta_001", "draft"))).toMatchObject({ status: "DRAFTED", bufferPostId: "post1", slotAt: null });
    t.setRows([FIXTURE, logRow({ date_uk: "2026-12-10" }), logRow({ folder: "gitrepos_insta_002" })]);
    t.deps.cfg = { ...t.deps.cfg, draftFolder: "gitrepos_insta_002" };
    expect((await runReels(t.deps)).outcome).toBe("draft already DRAFTED");
    expect(buffer.inputs).toHaveLength(1);
    expect(t.rebuilds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Buffer client, Drive, redaction
// ---------------------------------------------------------------------------

describe("Buffer reel client", () => {
  const reply = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
  const input = reelPostInput({ channelId: "c", text: "t", assetId: "a", dueAt: new Date("2026-12-15T20:42:00Z") });

  it("classifies create outcomes", async () => {
    const b = (f: typeof fetch) => new ReelBuffer({ apiKey: "k", fetchImpl: f, sleep: async () => {} });
    expect(await b(reply(200, { data: { createPost: { __typename: "PostActionSuccess", post: { id: "p1" } } } })).createPost(input)).toEqual({ kind: "created", id: "p1" });
    expect((await b(reply(200, { data: { createPost: { __typename: "InvalidInputError", message: "bad" } } })).createPost(input)).kind).toBe("rejected");
    expect((await b(reply(400, "bad request")).createPost(input)).kind).toBe("rejected");
    expect((await b(reply(502, "gateway")).createPost(input)).kind).toBe("ambiguous");
    expect((await b(reply(200, "<html>")).createPost(input)).kind).toBe("ambiguous");
    expect((await b(reply(200, { errors: [{ message: "internal" }] })).createPost(input)).kind).toBe("ambiguous");
    expect((await b((async () => { throw new Error("timeout"); }) as unknown as typeof fetch).createPost(input)).kind).toBe("ambiguous");
  });

  it("uploads bytes with tus headers to the uploads service", async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, headers: init.headers as Record<string, string> };
      return new Response(JSON.stringify({ id: "as1", status: "ready", thumbnail: null }), { status: 201 });
    }) as unknown as typeof fetch;
    const a = await new ReelBuffer({ apiKey: "k", fetchImpl: f }).upload("org1", Buffer.alloc(10), "reel.mp4");
    expect(a).toEqual({ id: "as1", status: "ready", thumbnail: null });
    expect(seen!.url).toBe("https://uploads.buffer.com/uploads");
    expect(seen!.headers).toMatchObject({ "Tus-Resumable": "1.0.0", "Upload-Length": "10", "Content-Type": "application/offset+octet-stream" });
    expect(seen!.headers["Upload-Metadata"]).toBe(`filename ${Buffer.from("reel.mp4").toString("base64")},organizationId ${Buffer.from("org1").toString("base64")}`);
  });
});

describe("Drive (read-only, folder-scoped)", () => {
  const F = "folder-id-1234567890";
  const file = (over: Partial<DriveFile>): DriveFile => ({ id: "x", name: "n", mimeType: "video/mp4", parents: [F], size: "100", ...over });
  const drive = (files: Record<string, DriveFile[]>, meta: DriveFile): DriveLike => ({
    get: async () => meta,
    childrenNamed: async (parent, name) => files[`${parent}/${name}`] ?? [],
    download: async (id) => Buffer.from(`bytes of ${id}`),
  });
  const row = rowsOf(logRow())[0] as LogRow;

  it("only accepts the real .xlsx log inside the folder", async () => {
    const ok = file({ name: "gitrepos-insta-log.xlsx", mimeType: XLSX_MIME });
    await expect(downloadLog(drive({}, ok), "fid", F)).resolves.toBeInstanceOf(Buffer);
    await expect(downloadLog(drive({}, { ...ok, mimeType: "application/vnd.google-apps.spreadsheet" }), "fid", F)).rejects.toThrow(/not an .xlsx/);
    await expect(downloadLog(drive({}, { ...ok, parents: ["elsewhere"] }), "fid", F)).rejects.toThrow(/not in the handoff folder/);
  });

  it("needs exactly one real child folder and one regular file per name; no shortcuts", async () => {
    const files = {
      [`${F}/gitrepos_insta_001`]: [file({ id: "d1", mimeType: FOLDER_MIME })],
      "d1/reel.mp4": [file({ id: "v" })],
      "d1/caption.txt": [file({ id: "c", mimeType: "text/plain" })],
      "d1/link.txt": [file({ id: "l", mimeType: "text/plain" })],
    };
    await expect(downloadReel(drive(files, file({})), F, row)).resolves.toMatchObject({ caption: "bytes of c", link: "bytes of l" });
    await expect(downloadReel(drive({ ...files, [`${F}/gitrepos_insta_001`]: [file({ mimeType: "application/vnd.google-apps.shortcut" })] }, file({})), F, row)).rejects.toThrow(/shortcuts are not followed/);
    await expect(downloadReel(drive({ ...files, "d1/link.txt": [] }, file({})), F, row)).rejects.toThrow(/exactly one file, found 0/);
    await expect(downloadReel(drive({ ...files, "d1/reel.mp4": [file({ id: "v", size: String(200 * 1024 * 1024) })] }, file({})), F, row)).rejects.toThrow(/limit 100 MB/);
  });

  it("signs a drive.readonly JWT with the service-account key", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = parseServiceAccountKey(JSON.stringify({ type: "service_account", client_email: "reels@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
    const jwt = jwtAssertion(key, new Date("2026-12-15T19:30:00Z"));
    const [h, c, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toMatchObject({ iss: "reels@p.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/drive.readonly" });
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    expect(() => parseServiceAccountKey("{not json")).toThrow(/not valid JSON/);
  });
});

describe("redaction", () => {
  beforeEach(clearSecrets);
  it("scrubs registered IDs, keys and bearer tokens", () => {
    registerSecret("1AbCdEfGhIjKlMnOpQrStUvWxYz", "folder id");
    const out = redact(new Error("Drive HTTP 404: File not found: 1AbCdEfGhIjKlMnOpQrStUvWxYz (Authorization: Bearer ya29.abc-DEF_123)"));
    expect(out).toBe("Drive HTTP 404: File not found: <folder id> (Authorization: Bearer <redacted>)");
  });
});

// ---------------------------------------------------------------------------
// Worker dispatch + /latest
// ---------------------------------------------------------------------------

describe("cron Worker reels dispatch", () => {
  const at = (iso: string) => new Date(iso);
  const run = (status: string): RunInfo => ({ id: 1, workflow: "reels.yml", status, conclusion: null, createdAt: "2026-12-15T19:30:00Z", event: "workflow_dispatch" });

  it("dispatches on every tick 19:30–20:20 UK (GMT and BST) until settled", () => {
    const ticks = ["19:20", "19:30", "19:40", "19:50", "20:00", "20:10", "20:20", "20:30"];
    expect(ticks.map((t) => reelsDecision(at(`2026-12-15T${t}:00Z`), [], false).dispatch)).toEqual([false, true, true, true, true, true, true, false]);
    expect(reelsDecision(at("2026-07-15T18:30:00Z"), [], false).dispatch).toBe(true); // 19:30 BST
    expect(reelsDecision(at("2026-07-15T19:30:00Z"), [], false).dispatch).toBe(false); // 20:30 BST
    expect(reelsDecision(at("2026-12-15T19:40:00Z"), [], true).dispatch).toBe(false);
    expect(reelsDecision(at("2026-12-15T19:40:00Z"), [run("in_progress")], false).dispatch).toBe(false);
    expect(reelsDecision(at("2026-12-15T19:40:00Z"), [run("completed")], false).dispatch).toBe(true);
  });

  it("dispatches 04:05–06:00 UK on Tue/Thu/Sat/Sun only (morning)", () => {
    const ticks = ["03:55", "04:05", "04:15", "05:55", "06:05"];
    expect(ticks.map((t) => reelsDecision(at(`2026-12-15T${t}:00Z`), [], false).dispatch)).toEqual([false, true, true, true, false]); // Tue
    expect(reelsDecision(at("2026-12-16T04:15:00Z"), [], false).dispatch).toBe(false); // Wed
    expect(reelsDecision(at("2026-12-19T04:15:00Z"), [], false).reason).toMatch(/^morning/); // Sat
    expect(reelsDecision(at("2026-07-14T03:05:00Z"), [], false).dispatch).toBe(true); // 04:05 BST Tue
  });
});

describe("/latest reels", () => {
  it("lists a live reel with its repo link; hidden repos are dropped", () => {
    const opts = { now: new Date("2026-12-15T20:00:00Z"), info: new Map(), onSite: () => true };
    const reels = [{ folder: "gitrepos_insta_001", slotAt: "2026-12-15T20:42:00.000Z", repoUrl: URL, title: "The diagram nobody drew", thumbnailUrl: "https://cdn.example/t.jpg" }];
    const reelRepos = new Map([["acme/floorplan", { id: 42, summary: "Maps your code.", description: null }]]);
    const out = buildLatest([], { ...opts, hidden: { ids: new Set(), names: new Set() }, reels, reelRepos });
    expect(out).toEqual([
      {
        id: "reel-gitrepos-insta-001",
        kind: "reel",
        slotAt: "2026-12-15T20:42:00.000Z",
        title: "The diagram nobody drew",
        coverUrl: "https://cdn.example/t.jpg",
        repos: [{ id: 42, owner: "acme", name: "floorplan", line: "Maps your code.", onSite: true }],
      },
    ]);
    expect(reelLatestId("gitrepos_insta_001")).toMatch(/^[a-z0-9-]+$/);
    // Once its YouTube Short is public, it links to it like the long-form video.
    const yt = buildLatest([], { ...opts, hidden: { ids: new Set(), names: new Set() }, reels: [{ ...reels[0], youtubeId: "vid00000001" }], reelRepos });
    expect(yt[0].source).toEqual({ url: "https://www.youtube.com/shorts/vid00000001", label: "YouTube" });
    expect(buildLatest([], { ...opts, hidden: { ids: new Set(), names: new Set() }, reels: [{ ...reels[0], youtubeId: "bad id" }], reelRepos })[0].source).toBeUndefined();
    expect(buildLatest([], { ...opts, hidden: { ids: new Set([42]), names: new Set() }, reels, reelRepos })).toEqual([]);
  });
});
