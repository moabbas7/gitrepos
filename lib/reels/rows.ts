/**
 * The producer's log (worksheet `reels`): header check, row parsing and reel selection. Pure.
 * Only rows whose status is exactly READY are ever used; gitrepos_insta_000 and its TEST row are
 * permanent fixtures and never publish. Duplicates or malformed rows stop the run.
 */
import { excelSerialToDate } from "./xlsx";

export const LOG_SHEET = "reels";
export const LOG_FILE_NAME = "gitrepos-insta-log.xlsx";
export const HEADERS = [
  "folder",
  "status",
  "date_uk",
  "slot",
  "ready_at_utc",
  "video_file",
  "caption_file",
  "link_file",
  "caption",
  "repo_url",
  "comment_keyword",
  "ig_post_id",
  "tiktok_post_id",
  "youtube_post_id",
  "posted_at_utc",
  "notes",
] as const;
export type Header = (typeof HEADERS)[number];
export type LogRow = Record<Header, string> & { rowNumber: number };

export const FIXTURE_FOLDER = "gitrepos_insta_000";
export const FOLDER_RE = /^gitrepos_insta_\d{3,}$/;
export const GITHUB_REPO_RE = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/?$/;
const FILE_RE = /^[^/\\]+$/;
const NUMERIC = /^\d+(\.\d+)?$/;

export class LogError extends Error {}

export const isFixture = (r: Pick<LogRow, "folder" | "status">) => r.folder === FIXTURE_FOLDER || r.status === "TEST";

/** Caption/link text as compared and posted: no BOM, LF line ends, no trailing whitespace. */
export function normText(s: string): string {
  return s
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();
}

function dateCell(v: string, date1904: boolean): string {
  const t = v.trim();
  if (NUMERIC.test(t)) return excelSerialToDate(Number(t), date1904).toISOString().slice(0, 10);
  return t;
}

function instantCell(v: string, date1904: boolean): string {
  const t = v.trim();
  if (NUMERIC.test(t)) return excelSerialToDate(Number(t), date1904).toISOString();
  return t;
}

/** Sheet cells -> rows. Throws LogError if the headers aren't exactly the agreed ones. */
export function parseLog(cells: readonly string[][], date1904 = false): LogRow[] {
  const head = (cells[0] ?? []).map((h) => h.trim());
  while (head.length > HEADERS.length && head[head.length - 1] === "") head.pop();
  if (head.length !== HEADERS.length || HEADERS.some((h, i) => head[i] !== h)) {
    throw new LogError(`log headers are not as agreed: got [${head.join(", ")}]`);
  }
  const out: LogRow[] = [];
  cells.slice(1).forEach((c, i) => {
    if (!c.some((v) => v.trim() !== "")) return;
    const row = Object.fromEntries(HEADERS.map((h, j) => [h, (c[j] ?? "").trim()])) as Record<Header, string>;
    // Multi-line text keeps its line breaks; everything else is single-line.
    row.caption = c[HEADERS.indexOf("caption")] ?? "";
    row.date_uk = dateCell(row.date_uk, date1904);
    row.ready_at_utc = instantCell(row.ready_at_utc, date1904);
    out.push({ ...row, rowNumber: i + 2 });
  });
  return out;
}

/** Problems with a READY row's own fields (empty = fine). */
export function rowProblems(r: LogRow): string[] {
  const p: string[] = [];
  if (!FOLDER_RE.test(r.folder)) p.push(`folder "${r.folder}" is not gitrepos_insta_NNN`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date_uk) || Number.isNaN(Date.parse(`${r.date_uk}T00:00:00Z`))) p.push(`date_uk "${r.date_uk}" is not YYYY-MM-DD`);
  if (r.slot !== "morning" && r.slot !== "evening") p.push(`slot "${r.slot}" is not morning or evening`);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(r.ready_at_utc) || Number.isNaN(Date.parse(r.ready_at_utc))) p.push(`ready_at_utc "${r.ready_at_utc}" is not an ISO 8601 timestamp`);
  for (const f of ["video_file", "caption_file", "link_file"] as const) if (!r[f] || !FILE_RE.test(r[f])) p.push(`${f} "${r[f]}" is not a plain file name`);
  if (r.video_file && !/\.mp4$/i.test(r.video_file)) p.push(`video_file "${r.video_file}" is not an .mp4`);
  if (!normText(r.caption)) p.push("caption is empty");
  if (!GITHUB_REPO_RE.test(r.repo_url)) p.push(`repo_url "${r.repo_url}" is not a GitHub repo URL`);
  return p;
}

export type Selection =
  | { kind: "found"; row: LogRow }
  | { kind: "none" }
  | { kind: "blocked"; reason: string; folder?: string };

/** Duplicates among READY rows anywhere stop the run (the producer must fix the log). */
function duplicateProblem(ready: readonly LogRow[], all: readonly LogRow[]): string | null {
  const seen = new Map<string, number>();
  for (const r of ready) {
    const k = `${r.date_uk}/${r.slot}`;
    if (seen.has(k)) return `duplicate READY rows for ${r.date_uk} ${r.slot} (rows ${seen.get(k)} and ${r.rowNumber})`;
    seen.set(k, r.rowNumber);
  }
  for (const r of ready) {
    const same = all.filter((x) => x.folder === r.folder);
    if (same.length > 1) return `folder ${r.folder} appears in ${same.length} rows (${same.map((x) => x.rowNumber).join(", ")})`;
  }
  return null;
}

/** The READY row for one date + slot (live and dry-run), or for one folder (the approved draft). */
export function selectReel(rows: readonly LogRow[], want: { dateUk: string; slot: "morning" | "evening" } | { folder: string }): Selection {
  const real = rows.filter((r) => !isFixture(r));
  const ready = real.filter((r) => r.status === "READY");
  const dup = duplicateProblem(ready, real);
  if (dup) return { kind: "blocked", reason: dup };
  const row = "folder" in want ? ready.find((r) => r.folder === want.folder) : ready.find((r) => r.date_uk === want.dateUk && r.slot === want.slot);
  if (!row) return { kind: "none" };
  const problems = rowProblems(row);
  if (problems.length) return { kind: "blocked", reason: `row ${row.rowNumber}: ${problems.join("; ")}`, folder: FOLDER_RE.test(row.folder) ? row.folder : undefined };
  return { kind: "found", row };
}

/** The caption's hook (text before the first colon on its first line), for /latest. */
export function captionTitle(caption: string): string {
  const first = normText(caption).split("\n")[0] ?? "";
  const colon = first.indexOf(":");
  const t = (colon > 0 && colon <= 80 ? first.slice(0, colon) : first).trim();
  return t.length > 80 ? `${t.slice(0, 79).trimEnd()}…` : t || "Reel";
}
