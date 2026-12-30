/** Writing the insights and brief sheets into the Excel log without touching anything else. */
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { applyMigrations, sqliteDb } from "@/lib/db/sqlite";
import type { BriefRow } from "@/lib/learning/brief";
import type { InsightRow } from "@/lib/learning/insights";
import { mergeBrief, mergeInsights, updateLog } from "@/lib/learning/log-sheets";
import { driveLogFile, writeLog, type LogFile } from "@/lib/learning/log-write";
import { reportLines, runLearning, type LearnDeps } from "@/lib/learning/run";
import { SCHEDULE_HEADER, scheduleBriefLine, scheduleRows } from "@/lib/learning/schedule";
import { parseReelsConfig } from "@/lib/reels/config";
import { insertPost } from "@/lib/social/store";
import { listBackups, loadBackup, pruneBackups, saveBackup } from "@/lib/learning/store";
import { cellText, checkOnlyOurs, sheetNames, writeSheets } from "@/lib/learning/xlsx-write";
import { XLSX_MIME } from "@/lib/reels/drive";
import { LOG_FILE_NAME } from "@/lib/reels/rows";
import { readSheet, unzip } from "@/lib/reels/xlsx";

/** A zip like Excel's: deflated entries, some with a data descriptor and an extra field. */
function zip(files: Record<string, string>): Buffer {
  const out: Buffer[] = [];
  const dir: Buffer[] = [];
  let offset = 0;
  Object.entries(files).forEach(([name, text], i) => {
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    const n = Buffer.from(name);
    const extra = i % 2 ? Buffer.from([0x14, 0xa2, 2, 0, 0, 0]) : Buffer.alloc(0);
    const flags = i % 2 ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    if (!flags) local.writeUInt32LE(data.length, 18);
    if (!flags) local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const descriptor = flags ? Buffer.alloc(16) : Buffer.alloc(0);
    if (flags) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(data.length, 8);
      descriptor.writeUInt32LE(raw.length, 12);
    }
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    out.push(local, n, extra, data, descriptor);
    dir.push(c, n);
    offset += 30 + n.length + extra.length + data.length + descriptor.length;
  });
  const cd = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...out, cd, end]);
}

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
/** The log as Excel saves it: a styled reels sheet, a notes sheet, and any extra sheets. */
function book(extra: Record<string, string> = {}): Buffer {
  const sheets = { reels: `<row r="1"><c r="A1" s="3" t="s"><v>0</v></c></row><row r="2"><c r="A2"><v>46000</v></c><c r="B2"><f>A2+1</f><v>46001</v></c></row>`, notes: "", ...extra };
  const names = Object.keys(sheets);
  return zip({
    "[Content_Types].xml": `<Types>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="x"/>`).join("")}</Types>`,
    "xl/workbook.xml": `<workbook xmlns:r="${R}"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 4}" r:id="rId${i + 1}"/>`).join("")}</sheets><definedNames/></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId9" Target="styles.xml"/></Relationships>`,
    "xl/sharedStrings.xml": "<sst><si><t>folder</t></si></sst>",
    "xl/styles.xml": "<styleSheet/>",
    ...Object.fromEntries(Object.values(sheets).map((x, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet><cols/><sheetData>${x}</sheetData><pageMargins left="1"/></worksheet>`])),
  });
}
const row = (n: number, cells: string[]) => `<row r="${n}">${cells.map((c, i) => `<c r="${String.fromCharCode(65 + i)}${n}" t="inlineStr"><is><t>${c}</t></is></c>`).join("")}</row>`;

const ins = (folder: string, worked = "w"): InsightRow => ({ folder, date_uk: "2027-02-27", worked, didnt_work: "d", numbers: "IG 1 view", updated_at_utc: "2027-03-01T02:00:00Z" });
const brief = (day: string, text = `brief ${day}`): BriefRow => ({ date_uk: day, platform: "Instagram", brief: text });
const rows = (b: Buffer, name: string) => readSheet(b, name).rows.map((r) => Array.from(r, (c) => c ?? ""));

describe("the two sheets", () => {
  it("adds them at the end; every other part stays byte-identical", () => {
    const old = book();
    const u = updateLog(old, { insights: [ins("f1", `<b> & "q" _x0041_ \u0007é 👍`)], brief: brief("2027-03-01", "line 1\nline 2") });
    expect(sheetNames(u.bytes!)).toEqual(["reels", "notes", "insights", "brief"]);
    expect(rows(u.bytes!, "insights")[1][2]).toMatch(/^<b> & "q" .*é 👍$/);
    expect(rows(u.bytes!, "brief")).toEqual([["date_uk", "platform", "brief"], ["2027-03-01", "Instagram", "line 1\nline 2"]]);
    const [a, b] = [unzip(old), unzip(u.bytes!)];
    for (const n of ["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml", "xl/sharedStrings.xml", "xl/styles.xml"]) expect(b.get(n)!.equals(a.get(n)!), n).toBe(true);
    expect(rows(u.bytes!, "reels")).toEqual(rows(old, "reels"));
    expect(u.insights).toEqual({ status: "written", rows: 1 });
  });

  it("updates them next time: a reel's row is refreshed, older rows and the sheet's own layout stay", () => {
    const one = updateLog(book(), { insights: [ins("f1"), ins("f2")], brief: brief("2027-03-01") }).bytes!;
    const two = updateLog(one, { insights: [ins("f2", "better"), ins("f3")], brief: brief("2027-03-02") }).bytes!;
    expect(sheetNames(two)).toEqual(["reels", "notes", "insights", "brief"]);
    expect(rows(two, "insights").map((r) => [r[0], r[2]])).toEqual([["folder", "worked"], ["f1", "w"], ["f2", "better"], ["f3", "w"]]);
    expect(rows(two, "brief").map((r) => r[0])).toEqual(["date_uk", "2027-03-02", "2027-03-01"]);
    expect(updateLog(two, { insights: [ins("f2", "better"), ins("f3")], brief: brief("2027-03-02") }).bytes!.equals(two)).toBe(true);
    const styled = book({ insights: row(1, ["folder", "date_uk", "worked", "didnt_work", "numbers", "updated_at_utc"]) + `<row r="2"><c r="A2" t="inlineStr"><is><t>f0</t></is></c><c r="B2"><v>46000</v></c></row>` });
    const s = updateLog(styled, { insights: [ins("f1")], brief: null }).bytes!;
    expect(rows(s, "insights")[1].slice(0, 2)).toEqual(["f0", "2025-12-09"]); // a date Excel turned into a number
    expect(unzip(s).get("xl/worksheets/sheet3.xml")!.toString()).toContain('<pageMargins left="1"/>');
  });

  it("keeps 30 days of briefs, newest first, one per day", () => {
    const days = Array.from({ length: 40 }, (_, i) => [new Date(Date.parse("2027-01-21") + i * 86_400_000).toISOString().slice(0, 10), "p", "old"]);
    const m = mergeBrief(days, brief("2027-03-01", "new"));
    expect(m).toHaveLength(31);
    expect([m[1], m[2][0], m.at(-1)![0]]).toEqual([["2027-03-01", "Instagram", "new"], "2027-02-28", "2027-01-31"]);
    expect(mergeInsights([["f1", "d", "old", "", "", ""]], [ins("f1")])).toHaveLength(2);
  });

  it("a sheet of the same name that isn't ours is left alone; the other is still written", () => {
    const old = book({ insights: row(1, ["my", "own", "notes"]) });
    const u = updateLog(old, { insights: [ins("f1")], brief: brief("2027-03-01") });
    expect(u.insights).toMatchObject({ status: "failed", note: expect.stringMatching(/other columns than ours, left alone/) });
    expect(u.brief.status).toBe("written");
    expect(unzip(u.bytes!).get("xl/worksheets/sheet3.xml")!.equals(unzip(old).get("xl/worksheets/sheet3.xml")!)).toBe(true);
    expect(updateLog(book({ Brief: "" }), { insights: null, brief: brief("2027-03-01") })).toMatchObject({ bytes: null, brief: { status: "failed" } });
  });

  it("refuses a workbook where anything else changed", () => {
    const old = book();
    expect(() => checkOnlyOurs(old, writeSheets(old, [{ name: "reels", rows: [["x"]] }]), ["insights"])).toThrow(/refused.*sheet1\.xml changed/);
    expect(() => checkOnlyOurs(old, writeSheets(old, [{ name: "other", rows: [["x"]] }]), ["insights"])).toThrow(/refused/);
    expect(cellText("a\u0000<")).toBe("a&lt;");
  });
});

const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");
/** One Drive file. `onVersion(n)` runs before the nth version check (someone else saving). */
function fakeFile(start: Buffer, onVersion: (n: number, save: (b: Buffer) => void) => void = () => {}) {
  const st = { bytes: start, revs: ["r1"], writes: 0, versions: 0, canEdit: true };
  const save = (b: Buffer) => {
    st.bytes = b;
    st.revs.push(`r${st.revs.length + 1}`);
  };
  const file: LogFile = {
    version: async () => {
      onVersion(++st.versions, save);
      return { modifiedTime: `t${st.revs.length}`, headRevisionId: st.revs.at(-1)!, md5: md5(st.bytes), canEdit: st.canEdit };
    },
    download: async () => st.bytes,
    replace: async (b) => {
      st.writes++;
      save(b);
    },
    revisions: async () => st.revs,
  };
  return { st, file };
}
async function write(f: ReturnType<typeof fakeFile>) {
  const db = sqliteDb();
  applyMigrations(db);
  let t = Date.parse("2027-03-01T02:00:00Z");
  const run = writeLog({
    file: f.file,
    build: (b) => updateLog(b, { insights: [ins("f1")], brief: null }).bytes,
    backup: (id, b) => saveBackup(db, id, b),
    dropBackup: (id) => db.run("DELETE FROM learn_log_backups WHERE id = ?", [id]).then(() => {}),
    now: () => new Date((t += 1000)),
    sleep: async () => {},
  });
  return { db, r: await run };
}

describe("replacing the file", () => {
  it("backs up the old version, then writes", async () => {
    const old = book();
    const f = fakeFile(old);
    const { db, r } = await write(f);
    expect(r).toEqual({ status: "written", tries: 1 });
    expect(rows(f.st.bytes, "insights")).toHaveLength(2);
    const ids = await listBackups(db);
    expect((await loadBackup(db, ids[0]))!.equals(old)).toBe(true);
  });

  it("starts again from the new version when someone saved meanwhile", async () => {
    const f = fakeFile(book(), (n, save) => n === 2 && save(book({ mine: row(1, ["their edit"]) })));
    const { db, r } = await write(f);
    expect(r).toEqual({ status: "written", tries: 2 });
    expect(sheetNames(f.st.bytes)).toEqual(["reels", "notes", "mine", "insights"]);
    expect(await listBackups(db)).toHaveLength(1);
  });

  it("gives up after 3 tries without writing", async () => {
    const f = fakeFile(book(), (n, save) => n % 2 === 0 && save(book({ mine: row(1, [`edit ${n}`]) })));
    const { db, r } = await write(f);
    expect(r).toEqual({ status: "gave up", tries: 3 });
    expect(f.st.writes).toBe(0);
    expect(await listBackups(db)).toEqual([]);
  });

  it("warns when someone saved in the moment before or right after our write", async () => {
    const f = fakeFile(book());
    const replace = f.file.replace;
    f.file.replace = async (b) => (f.st.revs.push("theirs"), replace(b));
    expect((await write(f)).r.warning).toMatch(/moment before our write/);
    const g = fakeFile(book(), (n, save) => n === 3 && save(book()));
    expect((await write(g)).r.warning).toMatch(/changed again right after/);
  });

  it("an upload that reports an error but went through is not repeated; one that didn't throws", async () => {
    const f = fakeFile(book());
    const replace = f.file.replace;
    f.file.replace = async (b) => (await replace(b), Promise.reject(new Error("timeout")));
    expect((await write(f)).r.status).toBe("written");
    expect(f.st.writes).toBe(1);
    const g = fakeFile(book());
    g.file.replace = () => Promise.reject(new Error("Drive HTTP 403"));
    await expect(write(g)).rejects.toThrow("Drive HTTP 403");
    const h = fakeFile(book());
    h.st.canEdit = false;
    await expect(write(h)).rejects.toThrow(/share that file with it as Editor/);
  });

  it("keeps the last 7 backups, in parts the D1 client can send", async () => {
    const db = sqliteDb();
    applyMigrations(db);
    const big = Buffer.alloc(1_000_000, 7);
    for (let i = 0; i < 9; i++) await saveBackup(db, `2027-03-0${i + 1}`, i === 8 ? big : Buffer.from(`v${i}`));
    await pruneBackups(db);
    expect(await listBackups(db)).toEqual([9, 8, 7, 6, 5, 4, 3].map((n) => `2027-03-0${n}`));
    expect((await loadBackup(db, "2027-03-09"))!.equals(big)).toBe(true);
    expect((await db.first<{ n: number }>("SELECT MAX(length(data)) AS n FROM learn_log_backups"))!.n).toBeLessThanOrEqual(600_000);
    expect(await loadBackup(db, "nope")).toBeNull();
  });
});

describe("Drive calls", () => {
  const meta = { name: LOG_FILE_NAME, mimeType: XLSX_MIME, parents: ["dir"], modifiedTime: "t", headRevisionId: "r", md5Checksum: "m", capabilities: { canModifyContent: true } };
  const client = (reply: object) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const file = driveLogFile({ token: async () => "tok", fileId: "FILE", folderId: "dir", fetchImpl: (async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response(JSON.stringify(reply)))) as never });
    return { calls, file };
  };

  it("only ever touches the one file, replacing its bytes as .xlsx (no conversion, no rename)", async () => {
    const { calls, file } = client(meta);
    expect(await file.version()).toEqual({ modifiedTime: "t", headRevisionId: "r", md5: "m", canEdit: true });
    await file.download();
    await file.replace(Buffer.from("x"));
    await file.revisions();
    for (const c of calls) expect(new URL(c.url).pathname).toMatch(/\/files\/FILE(\/revisions)?$/);
    const writes = calls.filter((c) => c.init.method);
    expect(writes).toHaveLength(1);
    expect(writes[0].init.method).toBe("PATCH");
    expect(new URL(writes[0].url).searchParams.get("uploadType")).toBe("media");
    expect((writes[0].init.headers as Record<string, string>)["Content-Type"]).toBe(XLSX_MIME);
  });

  it("refuses a Google Sheet, another file, another folder or the trash", async () => {
    await expect(client({ ...meta, mimeType: "application/vnd.google-apps.spreadsheet" }).file.version()).rejects.toThrow(/not an .xlsx/);
    await expect(client({ ...meta, name: "x.xlsx" }).file.version()).rejects.toThrow(/named/);
    await expect(client({ ...meta, parents: ["z"] }).file.version()).rejects.toThrow(/handoff folder/);
    await expect(client({ ...meta, trashed: true }).file.version()).rejects.toThrow(/trash/);
  });
});

/** Fixtures (never the real config files): carousels Mon + Wed 06:21 and Fri 10:41, morning reels Tue/Thu/Sat/Sun. */
const SOCIAL_PLAN = { daily: ["06:21"], dailyDays: ["Mon", "Wed"] as ("Mon" | "Wed")[], weekly: { weekday: "Fri" as const, time: "10:41" } };
const REELS_PLAN = parseReelsConfig({
  mode: "dry-run",
  channel: { id: "6b1ebae4ce80d47a499e1423", service: "instagram" },
  slots: [
    { slot: "morning", days: ["Tue", "Thu", "Sat", "Sun"], time: "06:21", readyBy: "04:00", window: { start: "04:05", cutoff: "06:05" } },
    { slot: "evening", days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], time: "20:42", readyBy: "20:25", window: { start: "19:30", cutoff: "20:25" } },
  ],
  draftFolder: null,
});

describe("the schedule sheet", () => {
  it("one row per UK day for the next 14 days: carousels, reels wanted, slots and ready-by times", () => {
    const r = scheduleRows(new Date("2026-12-28T02:00:00Z"), SOCIAL_PLAN, REELS_PLAN, [{ id: "daily-2026-12-28-0621", theme: "hidden-gems" }]);
    expect(r).toHaveLength(14);
    expect(r.map((x) => x.date_uk)).toEqual(Array.from({ length: 14 }, (_, i) => new Date(Date.parse("2026-12-28") + i * 86_400_000).toISOString().slice(0, 10)));
    expect(r.slice(0, 7)).toEqual([
      { date_uk: "2026-12-28", weekday: "Monday", carousel: "yes 06:21 (theme: Hidden gems)", launch_possible: "yes", reels_wanted: "1", reel_slots: "20:42 evening", ready_by: "20:25" },
      { date_uk: "2026-12-29", weekday: "Tuesday", carousel: "no", launch_possible: "yes", reels_wanted: "2", reel_slots: "06:21 morning, 20:42 evening", ready_by: "04:00, 20:25" },
      { date_uk: "2026-12-30", weekday: "Wednesday", carousel: "yes 06:21 (theme: tbd)", launch_possible: "yes", reels_wanted: "1", reel_slots: "20:42 evening", ready_by: "20:25" },
      { date_uk: "2026-12-31", weekday: "Thursday", carousel: "no", launch_possible: "yes", reels_wanted: "2", reel_slots: "06:21 morning, 20:42 evening", ready_by: "04:00, 20:25" },
      { date_uk: "2027-01-01", weekday: "Friday", carousel: "yes 10:41 (weekly recap)", launch_possible: "yes", reels_wanted: "1", reel_slots: "20:42 evening", ready_by: "20:25" },
      { date_uk: "2027-01-02", weekday: "Saturday", carousel: "no", launch_possible: "yes", reels_wanted: "2", reel_slots: "06:21 morning, 20:42 evening", ready_by: "04:00, 20:25" },
      { date_uk: "2027-01-03", weekday: "Sunday", carousel: "no", launch_possible: "yes", reels_wanted: "2", reel_slots: "06:21 morning, 20:42 evening", ready_by: "04:00, 20:25" },
    ]);
    // Three carousels and eleven reels a week.
    expect(r.slice(0, 7).filter((x) => x.carousel !== "no")).toHaveLength(3);
    expect(r.slice(0, 7).reduce((n, x) => n + Number(x.reels_wanted), 0)).toBe(11);
    expect(scheduleBriefLine(r)).toBe("TODAY (Monday): 1 reel wanted (20:42 evening ready by 20:25). The next 14 days are in the schedule sheet.");
    expect(scheduleBriefLine(r.slice(1))).toMatch(/^TODAY \(Tuesday\): 2 reels wanted \(06:21 morning ready by 04:00, 20:42 evening ready by 20:25\)/);
    // BST: still UK days and UK times.
    expect(scheduleRows(new Date("2027-07-05T23:30:00Z"), SOCIAL_PLAN, REELS_PLAN, [])[0]).toMatchObject({ date_uk: "2027-07-06", weekday: "Tuesday", reels_wanted: "2" });
  });

  it("is replaced whole each night, never touching the reels sheet", () => {
    const old = book({ schedule: row(1, [...SCHEDULE_HEADER]) + row(2, ["2026-01-01", "Thursday", "no", "yes", "2", "x", "y"]) });
    const fresh = scheduleRows(new Date("2026-12-28T02:00:00Z"), SOCIAL_PLAN, REELS_PLAN, []);
    const u = updateLog(old, { insights: null, brief: null, schedule: fresh });
    expect(u.schedule).toEqual({ status: "written", rows: 14 });
    const got = rows(u.bytes!, "schedule");
    expect(got[0]).toEqual([...SCHEDULE_HEADER]);
    expect(got.slice(1).map((x) => x[0])).toEqual(fresh.map((x) => x.date_uk));
    expect(rows(u.bytes!, "reels")).toEqual(rows(old, "reels"));
    expect(unzip(u.bytes!).get("xl/worksheets/sheet1.xml")!.equals(unzip(old).get("xl/worksheets/sheet1.xml")!)).toBe(true);
    // Someone else's "schedule" sheet is left alone.
    const theirs = updateLog(book({ schedule: row(1, ["my", "plan"]) }), { insights: null, brief: null, schedule: fresh });
    expect(theirs).toMatchObject({ bytes: null, schedule: { status: "failed", note: expect.stringMatching(/left alone/) } });
  });
});

describe("in the nightly run", () => {
  const deps = (db: LearnDeps["db"], log: LogFile, over: Partial<LearnDeps> = {}): LearnDeps => ({ db, cfg: { learning: "on" }, now: () => new Date("2027-03-01T02:00:00Z"), sleep: async () => {}, dryRun: false, buffer: { channels: async () => [], gql: async () => ({}) as never }, channels: { instagram: "ig" }, log, visits: null, ideas: async () => [{ repo: "a/idea", what: "IDEA TEXT", theme: "hidden-gems", gained7d: 5 }], ...over });
  const fresh = () => {
    const db = sqliteDb();
    applyMigrations(db);
    return db;
  };

  it("writes both sheets in one upload and reports the status, never the text", async () => {
    const f = fakeFile(book());
    const r = await runLearning(deps(fresh(), f.file));
    expect(f.st.writes).toBe(1);
    expect([r.report.insightsSheet, r.report.briefSheet]).toEqual(["written (0 rows)", "written (1 rows)"]);
    expect(rows(f.st.bytes, "brief")[1][2]).toContain("IDEA TEXT");
    expect(reportLines(r, false).join("\n") + JSON.stringify(r.report)).not.toMatch(/IDEA TEXT|a\/idea/);
  });

  it("writes the schedule sheet with known themes, and puts today's reels at the top of the brief", async () => {
    const db = fresh();
    await insertPost(db, { id: "daily-2027-03-03-0621", kind: "daily", slotAt: new Date("2027-03-03T06:21:00Z"), status: "generated", meta: { theme: "hidden-gems" } }, new Date("2027-03-01T01:00:00Z"));
    const f = fakeFile(book());
    const r = await runLearning(deps(db, f.file, { plan: { social: SOCIAL_PLAN, reels: REELS_PLAN } }));
    expect(f.st.writes).toBe(1);
    expect(r.report.scheduleSheet).toBe("written (14 rows)");
    expect(reportLines(r, false).join("\n")).toContain("**schedule sheet:** written (14 rows)");
    const sched = rows(f.st.bytes, "schedule");
    expect(sched[1].slice(0, 3)).toEqual(["2027-03-01", "Monday", "yes 06:21 (theme: tbd)"]);
    expect(sched[3].slice(0, 3)).toEqual(["2027-03-03", "Wednesday", "yes 06:21 (theme: Hidden gems)"]);
    expect(rows(f.st.bytes, "brief")[1][2]).toMatch(/^TODAY \(Monday\): 1 reel wanted/);
    expect(sheetNames(f.st.bytes)).toEqual(["reels", "notes", "insights", "brief", "schedule"]);
    // Without a plan the sheet isn't written.
    const g = fakeFile(book());
    expect((await runLearning(deps(fresh(), g.file))).report.scheduleSheet).toBe("not configured");
  });

  it("a file that keeps changing is flagged, and the report is still saved", async () => {
    const db = fresh();
    const f = fakeFile(book(), (n, save) => n % 2 === 0 && save(book({ mine: row(1, [`${n}`]) })));
    const r = await runLearning(deps(db, f.file));
    expect(r.report.briefSheet).toBe("gave up");
    expect(r.report.problems.join()).toMatch(/gave up after 3 tries/);
    expect(await db.first("SELECT status FROM learn_reports")).toBeTruthy();
  });

  it("a dry run reads and builds but doesn't upload, and says if the file is read-only", async () => {
    const f = fakeFile(book());
    f.st.canEdit = false;
    const r = await runLearning(deps(fresh(), f.file, { dryRun: true }));
    expect(f.st.writes).toBe(0);
    expect(r.report.briefSheet).toBe("dry run: would be written (1 rows)");
    expect(r.report.problems.join()).toMatch(/Share the file with it as Editor/);
  });
});
