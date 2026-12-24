/**
 * Writes whole worksheets into an existing .xlsx without touching anything else: the zip entries of
 * every other part are copied as they are, byte for byte. A new sheet is added at the end of the
 * workbook (three index parts get one extra element each). checkOnlyOurs() proves it afterwards.
 */
import { crc32, deflateRawSync } from "node:zlib";
import { readSheet, unzip, XlsxError } from "@/lib/reels/xlsx";

interface Entry {
  name: string;
  /** The central directory record without name, extra field and comment (46 bytes). */
  head: Buffer;
  extra: Buffer;
  comment: Buffer;
  data: Buffer;
}

function readEntries(buf: Buffer): Entry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new XlsxError("not a zip file (no end of central directory)");
  const out: Entry[] = [];
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new XlsxError("corrupt zip central directory");
    const head = Buffer.from(buf.subarray(p, p + 46));
    const [nl, xl, cl] = [head.readUInt16LE(28), head.readUInt16LE(30), head.readUInt16LE(32)];
    const name = buf.subarray(p + 46, p + 46 + nl).toString("utf8");
    if (head.readUInt16LE(8) & 1) throw new XlsxError("the workbook is encrypted");
    const size = head.readUInt32LE(20);
    const local = head.readUInt32LE(42);
    if (size === 0xffffffff || local === 0xffffffff) throw new XlsxError("zip64 archives are not supported");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.push({ name, head, extra: Buffer.from(buf.subarray(p + 46 + nl, p + 46 + nl + xl)), comment: Buffer.from(buf.subarray(p + 46 + nl + xl, p + 46 + nl + xl + cl)), data: Buffer.from(buf.subarray(start, start + size)) });
    p += 46 + nl + xl + cl;
  }
  return out;
}

function packed(name: string, text: string, old?: Entry): Entry {
  const raw = Buffer.from(text, "utf8");
  const data = deflateRawSync(raw);
  const head = old ? Buffer.from(old.head) : Buffer.alloc(46);
  if (!old) {
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x21, 14); // 1980-01-01
  }
  head.writeUInt16LE(8, 10);
  head.writeUInt32LE(crc32(raw), 16);
  head.writeUInt32LE(data.length, 20);
  head.writeUInt32LE(raw.length, 24);
  return { name, head, extra: Buffer.alloc(0), comment: old?.comment ?? Buffer.alloc(0), data };
}

function writeEntries(entries: readonly Entry[]): Buffer {
  const files: Buffer[] = [];
  const dir: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const h = Buffer.from(e.head);
    h.writeUInt16LE(h.readUInt16LE(8) & ~8, 8); // sizes are in the header, no data descriptor
    h.writeUInt16LE(name.length, 28);
    h.writeUInt16LE(e.extra.length, 30);
    h.writeUInt16LE(e.comment.length, 32);
    h.writeUInt32LE(offset, 42);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    h.copy(local, 4, 6, 28); // version needed … uncompressed size
    local.writeUInt16LE(name.length, 26);
    files.push(local, name, e.data);
    dir.push(h, name, e.extra, e.comment);
    offset += 30 + name.length + e.data.length;
  }
  const cd = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, cd, end]);
}

/** Text safe inside a cell: XML escaped, no characters XML forbids, within Excel's cell limit. */
export function cellText(s: string): string {
  return s
    .slice(0, 32_000)
    .toWellFormed()
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, "_x005F_")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const column = (i: number) => String.fromCharCode(65 + i);

function sheetData(rows: readonly (readonly string[])[]): string {
  const xml = rows.map((r, y) => `<row r="${y + 1}">${r.map((v, x) => (v === "" ? "" : `<c r="${column(x)}${y + 1}" t="inlineStr"><is><t xml:space="preserve">${cellText(v)}</t></is></c>`)).join("")}</row>`).join("");
  return `<sheetData>${xml}</sheetData>`;
}

const WB = "xl/workbook.xml";
const RELS = "xl/_rels/workbook.xml.rels";
const TYPES = "[Content_Types].xml";
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const DOC_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const SHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const SHEET_DATA = /<sheetData\b[^>]*\/>|<sheetData\b[^>]*>[\s\S]*<\/sheetData>/;

const attr = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];

/** Worksheet names in workbook order. */
export const sheetNames = (xlsx: Buffer) => [...(unzip(xlsx).get(WB)?.toString("utf8") ?? "").matchAll(/<sheet\b[^>]*>/g)].map((m) => attr(m[0], "name") ?? "");

/** The part a worksheet is stored in. */
function sheetPart(parts: ReadonlyMap<string, string>, name: string): string | null {
  const tag = [...parts.get(WB)!.matchAll(/<sheet\b[^>]*>/g)].map((m) => m[0]).find((t) => attr(t, "name") === name);
  if (!tag) return null;
  const id = attr(tag, "[\\w]+:id");
  const target = [...parts.get(RELS)!.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((t) => attr(t, "Id") === id);
  const t = target && attr(target, "Target");
  if (!t) throw new XlsxError(`worksheet "${name}" has no relationship target`);
  return t.startsWith("/") ? t.slice(1) : `xl/${t.replace(/^\.\//, "")}`;
}

function insertBefore(xml: string, end: string, add: string, part: string): string {
  const i = xml.lastIndexOf(end);
  if (i < 0) throw new XlsxError(`${part} is not as expected (no ${end})`);
  return xml.slice(0, i) + add + xml.slice(i);
}

export interface NewSheet {
  name: string;
  /** Header row first. */
  rows: readonly (readonly string[])[];
}

export function writeSheets(xlsx: Buffer, sheets: readonly NewSheet[]): Buffer {
  const entries = readEntries(xlsx);
  const files = unzip(xlsx);
  const parts = new Map<string, string>();
  for (const n of [WB, RELS, TYPES]) {
    const b = files.get(n);
    if (!b) throw new XlsxError(`workbook has no ${n}`);
    parts.set(n, b.toString("utf8"));
  }
  if (parts.get(WB)!.includes("purl.oclc.org/ooxml")) throw new XlsxError("strict OOXML workbooks are not supported");
  const added = new Set<string>();
  for (const s of sheets) {
    const dimension = `<dimension ref="A1:${column(Math.max(0, s.rows[0].length - 1))}${Math.max(1, s.rows.length)}"/>`;
    const part = sheetPart(parts, s.name);
    if (part) {
      const xml = files.get(part)?.toString("utf8");
      if (!xml || !SHEET_DATA.test(xml)) throw new XlsxError(`worksheet "${s.name}" can't be read`);
      if (/<(tableParts|mergeCells|autoFilter)\b/.test(xml)) throw new XlsxError(`worksheet "${s.name}" has a table, filter or merged cells: remove them so it can be updated`);
      parts.set(part, xml.replace(/<dimension\b[^>]*\/>/, () => dimension).replace(SHEET_DATA, () => sheetData(s.rows)));
      continue;
    }
    let n = 1;
    while (files.has(`xl/worksheets/sheet${n}.xml`) || added.has(`xl/worksheets/sheet${n}.xml`)) n++;
    const path = `xl/worksheets/sheet${n}.xml`;
    added.add(path);
    const nums = (re: RegExp, xml: string) => [...xml.matchAll(re)].map((m) => Number(m[1]));
    const rid = `rId${Math.max(0, ...nums(/\sId="rId(\d+)"/g, parts.get(RELS)!)) + 1}`;
    const sheetId = Math.max(0, ...nums(/<sheet\b[^>]*\ssheetId="(\d+)"/g, parts.get(WB)!)) + 1;
    parts.set(WB, insertBefore(parts.get(WB)!, "</sheets>", `<sheet xmlns:r="${DOC_RELS}" name="${cellText(s.name)}" sheetId="${sheetId}" r:id="${rid}"/>`, WB));
    parts.set(RELS, insertBefore(parts.get(RELS)!, "</Relationships>", `<Relationship Id="${rid}" Type="${DOC_RELS}/worksheet" Target="/${path}"/>`, RELS));
    parts.set(TYPES, insertBefore(parts.get(TYPES)!, "</Types>", `<Override PartName="/${path}" ContentType="${SHEET_TYPE}"/>`, TYPES));
    parts.set(path, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${MAIN}">${dimension}${sheetData(s.rows)}</worksheet>`);
  }
  const out = entries.map((e) => (parts.has(e.name) && parts.get(e.name) !== files.get(e.name)!.toString("utf8") ? packed(e.name, parts.get(e.name)!, e) : e));
  for (const p of added) out.push(packed(p, parts.get(p)!));
  return writeEntries(out);
}

/** Throws unless `after` is `before` with only the `ours` worksheets changed or added. */
export function checkOnlyOurs(before: Buffer, after: Buffer, ours: readonly string[]): void {
  const [a, b] = [unzip(before), unzip(after)];
  const fail = (why: string): never => {
    throw new XlsxError(`refused to write the workbook: ${why}`);
  };
  const text = (m: Map<string, Buffer>) => new Map([WB, RELS, TYPES].map((n) => [n, m.get(n)?.toString("utf8") ?? ""]));
  const mine = new Set(ours.map((n) => sheetPart(text(b), n)));
  const old = sheetNames(before);
  for (const n of ours) if (old.includes(n) && sheetPart(text(a), n) !== sheetPart(text(b), n)) fail(`sheet ${n} moved`);
  for (const n of old) if (!ours.includes(n) && mine.has(sheetPart(text(b), n))) fail(`sheet ${n} shares a part with ours`);
  for (const [name, bytes] of a) {
    const now = b.get(name);
    if (!now) fail(`${name} is missing`);
    if (now!.equals(bytes) || mine.has(name)) continue;
    // An index part may only have gained the elements for our new sheets.
    if (![WB, RELS, TYPES].includes(name)) fail(`${name} changed`);
    let rest = now!.toString("utf8");
    for (const m of rest.match(/<(?:sheet xmlns:r|Relationship|Override)\b[^>]*\/>/g) ?? []) if (!bytes.toString("utf8").includes(m)) rest = rest.replace(m, () => "");
    if (rest !== bytes.toString("utf8")) fail(`${name} changed`);
  }
  for (const name of b.keys()) if (!a.has(name) && !mine.has(name)) fail(`${name} was added`);
  const kept = sheetNames(after);
  if (kept.slice(0, old.length).join("\n") !== old.join("\n")) fail("the sheet order changed");
  for (const n of old) if (!ours.includes(n) && JSON.stringify(readSheet(before, n)) !== JSON.stringify(readSheet(after, n))) fail(`sheet ${n} changed`);
}
