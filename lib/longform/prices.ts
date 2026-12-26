/**
 * What the paid tools cost, read from their official pricing pages (config/longform-prices.json). Pure.
 * A price is only used when the page itself says "<plan> … $N … per month" in one unambiguous place;
 * a promotion, another currency, a yearly-only amount or two different amounts mean no price.
 */
import toolsJson from "@/config/longform-prices.json";

export interface PaidTool {
  name: string;
  plan: string;
  url: string;
  host: string;
  aliases: string[];
}

export interface Price {
  tool: string;
  plan: string;
  usdMonth: number;
  billed: "annual" | "monthly" | null;
  /** The page says "from" / "starting at". */
  startsAt: boolean;
  url: string;
  quote: string;
  fetchedAt: string;
}

/** A pricing page as the browser saw it. */
export interface PricePage {
  tool: string;
  url: string;
  status: number;
  text: string;
  fetchedAt: string;
}

/** Older than this, a price has to be read again. */
export const PRICE_MAX_AGE_MS = 7 * 86_400_000;
/** Fewer verified prices than this: no total anywhere. */
export const MIN_FOR_TOTAL = 3;

export const onHost = (url: string, host: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === host || u.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
};

export function parseTools(raw: unknown): PaidTool[] {
  const list = (raw as { tools?: Partial<PaidTool>[] })?.tools ?? [];
  const seen = new Set<string>();
  return list.map((t) => {
    if (!t.name || !t.plan || !t.url || !t.host || !onHost(t.url, t.host) || seen.has(t.name)) throw new Error(`config/longform-prices.json: "${t.name}" needs a unique name, a plan and an https url on its host`);
    seen.add(t.name);
    return { name: t.name, plan: t.plan, url: t.url, host: t.host, aliases: t.aliases ?? [] };
  });
}

export const TOOLS: PaidTool[] = parseTools(toolsJson);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

const AMOUNT = /(?:US\s?)?\$\s?(\d{1,4}(?:\.\d{1,2})?)(?![\d,.]*\d)/;
const PER_MONTH = /^\s*(?:USD)?[^$£€.]{0,30}?(?:\/|\bper\b|\ba\b|,)\s*(?:mo\b|month\b)/i;
const PROMO = /% off|\bregular price|\boriginal price|\bcurrent price|\bfirst (?:month|\d+ months)|\bfor (?:\d+|one|two|three|six) months\b|\bpromotion|\bcredits? (?:a|per) month|\btrial of\b|\bbonus\b/i;
const OTHER_DOLLAR = /\b(?:AUD|CAD|NZD|SGD|HKD|MXN)\b|(?:\b[A-Z]|CA|AU|NZ|HK|SG)\$/;

/** The plan's price on the page, or why there is none. */
export function findPrice(tool: PaidTool, page: PricePage): { price: Price } | { reason: string } {
  if (page.status !== 200) return { reason: `the page answered HTTP ${page.status}` };
  if (!onHost(page.url, tool.host)) return { reason: `it redirected away from ${tool.host}` };
  const text = tidy(page.text);
  // The plan's name as a heading: not "Everything in Pro", "Pro, plus" or "Pro+".
  const heading = new RegExp(`(?<!\\b(?:in|from|with|to|than|the|on|and|or|your)\\s)(?<![\\w+-])${esc(tool.plan)}(?![\\w+,.:-]|\\s\\+)`, "g");
  const found: Price[] = [];
  const why = new Set<string>();
  for (const m of text.matchAll(heading)) {
    const win = text.slice(m.index, m.index + 200);
    const a = AMOUNT.exec(win);
    if (!a || a.index > 120) {
      why.add(/[£€]\s?\d/.test(win) ? "the price is not in US dollars" : "no dollar price next to the plan");
      continue;
    }
    const before = win.slice(0, a.index);
    const after = win.slice(a.index + a[0].length);
    // Another plan's card, or a price in another currency first.
    if (/[£€]\s?\d/.test(before)) {
      why.add("the price is not in US dollars");
      continue;
    }
    const near = `${before}${a[0]}${after.slice(0, 60)}`;
    if (OTHER_DOLLAR.test(near)) {
      why.add("the dollars are not US dollars");
      continue;
    }
    if (PROMO.test(near)) {
      why.add("the page shows a promotion");
      continue;
    }
    const per = PER_MONTH.exec(after);
    if (!per) {
      why.add("the amount is not a price per month");
      continue;
    }
    const usdMonth = Number(a[1]);
    if (!(usdMonth > 0)) {
      why.add("the price is zero");
      continue;
    }
    const tail = after.slice(per[0].length, per[0].length + 40);
    found.push({
      tool: tool.name,
      plan: tool.plan,
      usdMonth,
      billed: /^[^$]*\b(?:billed (?:annually|yearly)|annual(?:ly)?|yearly)\b/i.test(tail) ? "annual" : /^[^$]*\bbilled monthly\b/i.test(tail) ? "monthly" : null,
      startsAt: /\b(?:from|starting (?:at|from)|starts at)\s*$/i.test(before),
      url: page.url,
      quote: win.slice(0, a.index + a[0].length + per[0].length).trim(),
      fetchedAt: page.fetchedAt,
    });
  }
  if (!found.length) return { reason: [...why][0] ?? `the "${tool.plan}" plan is not on the page` };
  if (new Set(found.map((p) => p.usdMonth)).size > 1) return { reason: `the page gives different amounts (${[...new Set(found.map((p) => `$${p.usdMonth}`))].join(", ")})` };
  return { price: found[0] };
}

/** Whether a stored price may be stated now: its quote still backs the amount, and it is recent. */
export function verified(p: Price, now: Date): boolean {
  const amount = AMOUNT.exec(p.quote);
  const age = now.getTime() - Date.parse(p.fetchedAt);
  return !!amount && Number(amount[1]) === p.usdMonth && p.quote.includes(p.plan) && age >= -60_000 && age <= PRICE_MAX_AGE_MS && /^https:\/\//.test(p.url);
}

export const perYear = (p: Pick<Price, "usdMonth">) => Math.round(p.usdMonth * 12 * 100) / 100;

/** "$9", "$9.99", "$1,240" */
export const usd = (n: number) => `$${n.toLocaleString("en-US", Number.isInteger(n) ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Yearly total in whole dollars (rounded down) of one price per tool, or null with fewer than 3. */
export function yearlyTotal(prices: readonly Price[], now: Date): number | null {
  const byTool = new Map(prices.filter((p) => verified(p, now)).map((p) => [p.tool, p]));
  if (byTool.size < MIN_FOR_TOTAL) return null;
  return Math.floor([...byTool.values()].reduce((s, p) => s + p.usdMonth * 12, 0));
}

/**
 * The paid tool a repo says it replaces, with the sentence that says so. Only the repo's own words
 * count: "alternative to X", "X alternative", "X, Y and Z alternative", "replacement for X".
 */
export function replacedTool(texts: readonly (string | null | undefined)[], tools: readonly PaidTool[] = TOOLS): { tool: PaidTool; quote: string } | null {
  for (const raw of texts) {
    const text = tidy(raw ?? "");
    if (!text) continue;
    let best: { tool: PaidTool; at: number; quote: string } | null = null;
    for (const tool of tools) {
      for (const n of [tool.name, ...tool.aliases]) {
        // A tool named with an ordinary word ("Make", "Linear") must be written as a name.
        const re = new RegExp(`(?:\\b(?:alternatives?|replacements?|substitute)\\s+(?:to|for|of)\\s+(?:[^.!?]{0,50}?[\\s,/(])?${esc(n)}(?![\\w-]))|(?:(?<![\\w-])${esc(n)}(?:(?:/|\\s*,\\s*(?:(?:and|or|&)\\s+)?|\\s+(?:and|or|&)\\s+)[A-Z][\\w.]*){0,6}\\s+(?:alternative|replacement)\\b)`);
        const m = re.exec(text);
        if (m && (!best || m.index < best.at)) {
          const start = Math.max(0, text.slice(0, m.index).search(/[^.!?]*$/));
          best = { tool, at: m.index, quote: tidy(text.slice(start, m.index + m[0].length)).slice(-220) };
        }
      }
    }
    if (best) return { tool: best.tool, quote: best.quote };
  }
  return null;
}


/** Gives each repo the price of the paid app it replaces; an app's price goes to one repo only. */
export function savedPrices<T extends { replaces: { tool: string } | null; price: Price | null }>(repos: readonly T[], prices: ReadonlyMap<string, Price>): T[] {
  const used = new Set<string>();
  return repos.map((r) => {
    const p = r.replaces && !used.has(r.replaces.tool) ? prices.get(r.replaces.tool) : undefined;
    if (p) used.add(p.tool);
    return { ...r, price: p ?? null };
  });
}
