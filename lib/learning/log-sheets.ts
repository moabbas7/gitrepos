/** The `insights`, `brief` and `schedule` sheets of the Excel log: merging our rows into what is there (pure). */
import { excelSerialToDate, readSheet, XlsxError } from "@/lib/reels/xlsx";
import { BRIEF_HEADER, type BriefRow } from "./brief";
import { INSIGHT_HEADER, type InsightRow } from "./insights";
import { SCHEDULE, SCHEDULE_HEADER, scheduleSheet, type ScheduleRow } from "./schedule";
import { checkOnlyOurs, sheetNames, writeSheets, type NewSheet } from "./xlsx-write";

export const INSIGHTS = "insights";
export const BRIEF = "brief";
export const KEEP_BRIEF_DAYS = 30;

/** Existing data rows of one of our sheets; [] when it doesn't exist or is empty. */
function current(xlsx: Buffer, name: string, header: readonly string[]): string[][] {
  const same = sheetNames(xlsx).filter((n) => n.toLowerCase() === name);
  if (!same.length) return [];
  if (same[0] !== name) throw new XlsxError(`there is already a sheet "${same[0]}"; ours must be called "${name}"`);
  const { rows, date1904 } = readSheet(xlsx, name);
  const text = rows.map((r) => Array.from(r, (c) => c ?? "")).filter((r) => r.some((c) => c.trim()));
  if (!text.length) return [];
  const head = text[0].map((c) => c.trim());
  while (head.at(-1) === "") head.pop();
  if (head.join("|") !== header.join("|")) throw new XlsxError(`sheet "${name}" has other columns than ours, left alone`);
  const d = (header as readonly string[]).indexOf("date_uk");
  return text.slice(1).map((r) => {
    const row = header.map((_, i) => r[i] ?? "");
    if (/^\d+(\.\d+)?$/.test(row[d])) row[d] = excelSerialToDate(Number(row[d]), date1904).toISOString().slice(0, 10);
    return row;
  });
}

export function mergeInsights(old: readonly string[][], fresh: readonly InsightRow[]): string[][] {
  const rows = new Map(old.map((r) => [r[0], [...r]]));
  for (const f of fresh) rows.set(f.folder, INSIGHT_HEADER.map((h) => f[h]));
  return [[...INSIGHT_HEADER], ...rows.values()];
}

/** Newest first, one row per day, the last 30 days. */
export function mergeBrief(old: readonly string[][], b: BriefRow): string[][] {
  const oldest = new Date(Date.parse(`${b.date_uk}T00:00:00Z`) - (KEEP_BRIEF_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = [BRIEF_HEADER.map((h) => b[h]), ...old.filter((r) => r[0] !== b.date_uk && r[0] >= oldest)];
  return [[...BRIEF_HEADER], ...rows.sort((x, y) => y[0].localeCompare(x[0]))];
}

export interface SheetResult {
  status: "written" | "failed" | "nothing to write";
  rows: number;
  note?: string;
}

/** The new workbook. One sheet that can't be written doesn't stop the others. */
export function updateLog(
  xlsx: Buffer,
  o: { insights: readonly InsightRow[] | null; brief: BriefRow | null; schedule?: readonly ScheduleRow[] | null },
): { bytes: Buffer | null; insights: SheetResult; brief: SheetResult; schedule: SheetResult } {
  const sheets: NewSheet[] = [];
  const one = (name: string, header: readonly string[], merge: ((old: string[][]) => string[][]) | null): SheetResult => {
    if (!merge) return { status: "nothing to write", rows: 0 };
    try {
      const rows = merge(current(xlsx, name, header));
      writeSheets(xlsx, [{ name, rows }]);
      sheets.push({ name, rows });
      return { status: "written", rows: rows.length - 1 };
    } catch (e) {
      return { status: "failed", rows: 0, note: (e as Error).message };
    }
  };
  const { insights: ins, brief: b } = o;
  const insights = one(INSIGHTS, INSIGHT_HEADER, ins ? (old) => mergeInsights(old, ins) : null);
  const brief = one(BRIEF, BRIEF_HEADER, b ? (old) => mergeBrief(old, b) : null);
  // Replaced whole every night: the old rows are only read to make sure the sheet is ours.
  const sch = o.schedule;
  const schedule = one(SCHEDULE, SCHEDULE_HEADER, sch?.length ? () => scheduleSheet(sch) : null);
  if (!sheets.length) return { bytes: null, insights, brief, schedule };
  const bytes = writeSheets(xlsx, sheets);
  checkOnlyOurs(xlsx, bytes, sheets.map((s) => s.name));
  return { bytes, insights, brief, schedule };
}
