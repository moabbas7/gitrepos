/**
 * Minimal read-only .xlsx reader: enough to read one worksheet's cell text. An .xlsx file is a zip
 * of XML parts; this reads the zip's central directory, inflates the parts it needs (node:zlib),
 * and parses the workbook, its relationships, the shared strings and the sheet with regular
 * expressions. No formulas are evaluated (cached values are read), and nothing is ever written.
 */
import { inflateRawSync } from "node:zlib";

export class XlsxError extends Error {}

/** Every file in a zip archive, by name. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new XlsxError("not a zip file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff) throw new XlsxError("zip64 archives are not supported");
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new XlsxError("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new XlsxError(`corrupt zip entry ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, inflateRawSync(data));
    else throw new XlsxError(`zip entry ${name} uses unsupported compression ${method}`);
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML text -> string (entities, and Excel's _xHHHH_ escapes for control characters). */
export function xmlText(s: string): string {
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
      e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m),
    )
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = xmlText(m[2]);
  return out;
}

/** Concatenated <t> text of a rich-text or plain string item (phonetic runs dropped). */
function runText(xml: string): string {
  const noPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  return [...noPhonetic.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g)].map((m) => xmlText(m[1] ?? "")).join("");
}

/** "AB12" -> 27 (zero-based column index). */
export function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref.toUpperCase())?.[0];
  if (!letters) throw new XlsxError(`bad cell reference "${ref}"`);
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export interface Sheet {
  /** Cell text by row (row 0 = the first row in the sheet), "" for empty cells. */
  rows: string[][];
  /** The workbook uses the 1904 date system (Excel for Mac, old files). */
  date1904: boolean;
}

/** Reads one worksheet by name. */
export function readSheet(xlsx: Buffer, sheetName: string): Sheet {
  const files = unzip(xlsx);
  const part = (name: string) => {
    const b = files.get(name);
    if (!b) throw new XlsxError(`workbook has no ${name}`);
    return b.toString("utf8");
  };
  const workbook = part("xl/workbook.xml");
  const date1904 = /<workbookPr\b[^>]*\bdate1904\s*=\s*"(1|true)"/i.test(workbook);
  const sheet = [...workbook.matchAll(/<sheet\b[^>]*\/?>/g)].map((m) => attrs(m[0])).find((a) => a.name === sheetName);
  if (!sheet) throw new XlsxError(`workbook has no worksheet named "${sheetName}"`);
  const rid = sheet["r:id"] ?? Object.entries(sheet).find(([k]) => k.endsWith(":id"))?.[1];
  const rel = [...part("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*\/?>/g)].map((m) => attrs(m[0])).find((a) => a.Id === rid);
  if (!rel?.Target) throw new XlsxError(`worksheet "${sheetName}" has no relationship target`);
  const target = rel.Target.startsWith("/") ? rel.Target.slice(1) : `xl/${rel.Target.replace(/^\.\//, "")}`;

  const shared = files.has("xl/sharedStrings.xml") ? [...part("xl/sharedStrings.xml").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)].map((m) => runText(m[1] ?? "")) : [];

  const rows: string[][] = [];
  for (const rm of part(target).matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g)) {
    const rowAttrs = attrs(rm[1] ?? rm[3] ?? "");
    const r = rowAttrs.r ? Number(rowAttrs.r) - 1 : rows.length;
    const cells: string[] = [];
    let next = 0;
    for (const cm of (rm[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attrs(cm[1]);
      const col = a.r ? columnIndex(a.r) : next;
      next = col + 1;
      const inner = cm[2] ?? "";
      const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let text = "";
      if (a.t === "s") text = v !== undefined ? (shared[Number(v)] ?? "") : "";
      else if (a.t === "inlineStr") text = runText(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? "");
      else if (a.t === "b") text = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else text = v !== undefined ? xmlText(v) : "";
      while (cells.length < col) cells.push("");
      cells[col] = text;
    }
    while (rows.length < r) rows.push([]);
    rows[r] = cells;
  }
  return { rows, date1904 };
}

/** Excel serial date (days since 1899-12-30, or 1904-01-01) -> UTC instant. */
export function excelSerialToDate(serial: number, date1904 = false): Date {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(epoch + Math.round(serial * 86_400_000));
}
