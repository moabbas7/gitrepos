/**
 * Reads launch sources: RSS/Atom feeds, the anthropic.com news page (it has no feed) and article
 * text. Pure parsing plus one fetch helper. Everything read here is data: it is quoted from and
 * checked against, never followed as instructions.
 */
import type { Source } from "./config";

export interface FeedItem {
  source: string;
  title: string;
  url: string;
  publishedAt: Date;
  summary: string;
  categories: string[];
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return NAMED[e.toLowerCase()] ?? m;
    const cp = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
  });
}

/** Tag-free, decoded, single-line text. */
export const plainText = (html: string) =>
  decodeEntities(decodeEntities(html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();

/** Without query, hash or trailing slash, so the same article has one URL. */
export function cleanUrl(raw: string): string | null {
  try {
    const u = new URL(decodeEntities(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim()));
    if (u.protocol !== "https:") return null;
    return `https://${u.hostname}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const tag = (xml: string, name: string) => new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(xml)?.[1] ?? null;

/** RSS 2.0 items and Atom entries. Items without a title, https link or valid date are dropped. */
export function parseFeed(xml: string, source: string): FeedItem[] {
  const out: FeedItem[] = [];
  for (const m of xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const b = m[2];
    const title = plainText(tag(b, "title") ?? "");
    const atom = /<link\b(?=[^>]*rel="alternate")[^>]*href="([^"]+)"/i.exec(b)?.[1] ?? /<link\b[^>]*href="([^"]+)"/i.exec(b)?.[1];
    const url = cleanUrl(tag(b, "link") ?? atom ?? "");
    const at = Date.parse(plainText(tag(b, "pubDate") ?? tag(b, "published") ?? tag(b, "updated") ?? ""));
    if (!title || !url || !Number.isFinite(at)) continue;
    const categories = [...b.matchAll(/<category\b[^>]*?(?:term="([^"]*)"[^>]*\/?>|>([\s\S]*?)<\/category>)/gi)].map((c) => plainText(c[1] ?? c[2] ?? "")).filter(Boolean);
    out.push({ source, title, url, publishedAt: new Date(at), summary: plainText(tag(b, "description") ?? tag(b, "summary") ?? "").slice(0, 1000), categories });
  }
  return out;
}

/**
 * anthropic.com/news: a date, then (within the same card) a link to /news/<slug> around an <h3>.
 * The page has dates only, so an item counts as published at 17:00 UTC that day (or now, if
 * earlier).
 */
export function parseAnthropicNews(html: string, source: string, now: Date): FeedItem[] {
  const out = new Map<string, FeedItem>();
  for (const m of html.matchAll(/>([A-Z][a-z]{2} \d{1,2}, \d{4})</g)) {
    const near = html.slice(m.index + m[0].length - 1, m.index + 1500);
    const card = /^((?:(?!<h3)[\s\S])*?)<a\b[^>]*href="(\/news\/[a-z0-9-]+)"[^>]*>\s*<h3[^>]*>([\s\S]*?)<\/h3>([\s\S]*)$/.exec(near);
    if (!card) continue;
    const day = Date.parse(`${m[1]} 17:00 UTC`);
    const url = `https://www.anthropic.com${card[2]}`;
    if (!Number.isFinite(day) || out.has(url)) continue;
    const category = plainText(card[1]);
    const p = /^(?:(?!<h3)[\s\S])*?<p[^>]*>([\s\S]*?)<\/p>/.exec(card[4])?.[1] ?? "";
    out.set(url, { source, title: plainText(card[3]), url, publishedAt: new Date(Math.min(day, now.getTime())), summary: plainText(p), categories: category ? [category] : [] });
  }
  return [...out.values()];
}

const BOILERPLATE = /(will be added to your daily email digest|See All\b|homepage feed|subscribe|newsletter|cookie|sign up for|all rights reserved|image credits?|Loading…|Share this|Techcrunch event|Disrupt 20\d\d|StrictlyVC|Most Popular|contact (me|us) at|affiliate)/i;

/** Where a page stops being about this item (a changelog page lists its neighbours below). */
const REST_OF_PAGE = /<h[2-4]\b[^>]*>(?:\s|<[^>]+>)*(?:earlier updates|related|more (?:from|news|stories|updates)|read next|recommended|keep reading|most popular|latest (?:in|news|stories))\b/i;

/** The article's own paragraphs and list items, one per line: never other items on the same page. */
export function articleText(html: string): string {
  let h = html.replace(/<(script|style|nav|header|footer|aside|figure|form|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ");
  // Several <article>s are a list of cards, not the text.
  const single = (h.match(/<article\b/gi) ?? []).length === 1 ? /<article\b[^>]*>([\s\S]*)<\/article>/i.exec(h)?.[1] : undefined;
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(h)?.[1];
  h = [single, main].find((x) => x && plainText(x).length > 200) ?? h;
  const h1 = h.search(/<h1\b/i);
  if (h1 > 0) h = h.slice(h1);
  const end = h.search(REST_OF_PAGE);
  if (end > 0) h = h.slice(0, end);
  const seen = new Set<string>();
  for (const m of h.matchAll(/<(p|li|h2)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = plainText(m[2]);
    if (t.length < 25 || BOILERPLATE.test(t)) continue;
    seen.add(t);
  }
  return [...seen].join("\n").slice(0, 12_000);
}

const UA = "Mozilla/5.0 (compatible; feed-reader/1.0)";

export async function fetchText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(url, { headers: { "User-Agent": UA, Accept: "text/html, application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Throws when the source can't be read or has no items (its format changed). */
export async function readSource(s: Source, now: Date, fetchImpl?: typeof fetch): Promise<FeedItem[]> {
  const body = await fetchText(s.url, fetchImpl);
  const items = s.kind === "anthropic-news" ? parseAnthropicNews(body, s.id, now) : parseFeed(body, s.id);
  if (!items.length) throw new Error("no items found (did its format change?)");
  // Only follow links on the source's own site.
  const host = new URL(s.url).hostname.replace(/^www\./, "");
  return items.filter((i) => new URL(i.url).hostname.replace(/^www\./, "") === host);
}
