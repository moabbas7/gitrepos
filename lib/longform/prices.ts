/**
 * What the paid tools cost, read from their official pricing pages (config/longform-prices.json). Pure.
 * A price is only used when the page itself says "<plan> … $N … per month" in one unambiguous place
 * and N is inside the tool's expected range. Enterprise, add-on, compliance and usage prices, a
 * promotion, another currency, a yearly-only amount or two different amounts mean no price.
 */
import toolsJson from "@/config/longform-prices.json";

export interface PaidTool {
  name: string;
  plan: string;
  /** Lowest and highest believable price, US dollars a month. */
  usdMonth: [number, number];
  /** The billing the page's monthly/yearly switch starts on, where the text doesn't say it. */
  shows: "annual" | "monthly" | null;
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
    const [lo, hi] = t.usdMonth ?? [];
    if (!(Number(lo) > 0 && Number(hi) > Number(lo)) || t.usdMonth!.length !== 2) throw new Error(`config/longform-prices.json: "${t.name}" needs usdMonth: [lowest, highest]`);
    if (t.shows && t.shows !== "annual" && t.shows !== "monthly") throw new Error(`config/longform-prices.json: "${t.name}": shows must be annual or monthly`);
    seen.add(t.name);
    return { name: t.name, plan: t.plan, usdMonth: [lo!, hi!], shows: t.shows ?? null, url: t.url, host: t.host, aliases: t.aliases ?? [] };
  });
}

export const TOOLS: PaidTool[] = parseTools(toolsJson);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

const AMOUNT = /(?:US\s?)?\$\s?(\d{1,4}(?:\.\d{1,2})?)(?![\d,.]*\d)/;
const PER_MONTH = /^\s*(?:USD)?[^$£€.]{0,30}?(?:\/|\bper\b|\ba\b|,)\s*(?:mo\b|month\b)/i;
const PROMO = /% off|\bregular price|\boriginal price|\bcurrent price|\bfirst (?:month|\d+ months)|\bfor (?:\d+|one|two|three|six) months\b|\bpromotion|\bcredits? (?:a|per) month|\btrial of\b|\bbonus\b/i;
const OTHER_DOLLAR = /\b(?:AUD|CAD|NZD|SGD|HKD|MXN)\b|(?:\b[A-Z]|CA|AU|NZ|HK|SG)\$/;

/** Prices of something other than the plan itself. */
const NOT_THE_PLAN = /\benterprise\b|\badd[\s-]?ons?\b|\bcompliance\b|\bcontact (?:sales|us)\b|\boverages?\b|\bmetered\b|\bpay[ -]as[ -]you[ -]go\b|\busage[ -]based\b|\b(?:per[ -]|additional |extra |on-demand )usage\b/i;
const PER_UNIT = /(?:\/|\bper\b)\s*(?:[\d.,]+\s*[km]?\s*)?(?:[KMGT]B|(?:AI )?(?:requests?|credits?|tokens?)|runs?|tasks?|minutes?|hours?|projects?|events?|invocations?|messages?|builds?|checks?|operations?|domains?)\b/i;
const wrongKind = (s: string) => NOT_THE_PLAN.test(s) || PER_UNIT.test(s);

const ANNUAL = /\b(?:(?:billed|paid|paying|pay) (?:annually|yearly)|(?:annual|yearly) (?:billing|subscription|plan)|annually|yearly)\b/i;
const MONTHLY = /\b(?:billed|paid|paying) monthly\b/i;
/** "($12.50 billed monthly)", "or $7 billed monthly", ". $20 if billed monthly" after a yearly-billed price. */
const OR_MONTHLY = /(?:\(|\bor |[.,;] )((?:US\s?)?\$\s?(\d{1,4}(?:\.\d{1,2})?)\s*(?:USD)?[^$£€.;()]{0,30}?\b(?:billed|paid|paying) monthly)\b/i;

/** How the amount is billed, from the words around it (`before` starts at the plan's name). */
function billing(before: string, tail: string, usdMonth: number): Price["billed"] {
  const next = /^[^$£€]*/.exec(tail)![0].slice(0, 40);
  if (MONTHLY.test(next)) return "monthly";
  if (ANNUAL.test(next)) return "annual";
  // "$5 /month · $60 billed yearly", "$5 / month Pay $60 / year"
  const year = /^([^$£€]{0,40})\$\s?([\d,]+(?:\.\d+)?)\s*(?:USD)?\s*(?:billed (?:annually|yearly)|(?:\/|per|a)\s*(?:yr|year))\b/i.exec(tail);
  if (year && !/\bor\s*$/i.test(year[1]) && Math.abs(Number(year[2].replace(/,/g, "")) / (usdMonth * 12) - 1) < 0.03) return "annual";
  if (MONTHLY.test(before)) return "monthly";
  return /\bbilled (?:annually|yearly)\b/i.test(before) ? "annual" : null;
}

const inRange = (tool: PaidTool, n: number) => n >= tool.usdMonth[0] && n <= tool.usdMonth[1];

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
    const end = a.index + a[0].length + per[0].length;
    const quote = win.slice(0, end).trim();
    const tail = text.slice(m.index + end, m.index + end + 130);
    if (wrongKind(quote) || /^[^$.]{0,12}\b(?:add[\s-]?on|overage)\b/i.test(tail)) {
      why.add("the amount is for Enterprise, an add-on or usage, not for the plan");
      continue;
    }
    const base = { tool: tool.name, plan: tool.plan, startsAt: /\b(?:from|starting (?:at|from)|starts at)\s*$/i.test(before), url: page.url, fetchedAt: page.fetchedAt };
    const billed = billing(before, tail, usdMonth);
    const add = (p: Pick<Price, "usdMonth" | "billed" | "quote">) => {
      if (inRange(tool, p.usdMonth)) found.push({ ...base, ...p });
      else why.add(`$${p.usdMonth} is outside the expected $${tool.usdMonth[0]}–$${tool.usdMonth[1]} a month`);
    };
    add({ usdMonth, billed: billed ?? tool.shows, quote });
    const alt = billed === "annual" ? OR_MONTHLY.exec(tail) : null;
    if (alt) {
      const q = text.slice(m.index, m.index + end + alt.index + alt[0].length).trim();
      if (!wrongKind(q)) add({ usdMonth: Number(alt[2]), billed: "monthly", quote: q });
    }
  }
  if (!found.length) return { reason: [...why][0] ?? `the "${tool.plan}" plan is not on the page` };
  // The price when paying monthly, if the page has it.
  const monthly = found.filter((p) => p.billed === "monthly");
  const use = monthly.length ? monthly : found;
  if (new Set(use.map((p) => p.usdMonth)).size > 1) return { reason: `the page gives different amounts (${[...new Set(use.map((p) => `$${p.usdMonth}`))].join(", ")})` };
  return { price: use.find((p) => p.billed) ?? use[0] };
}

/**
 * Whether a stored price may be stated now: it is for the plan in the config, inside its range, its
 * quote still backs the amount, and it is recent. Also stops a stored script from before a rule change.
 */
export function verified(p: Price, now: Date, tools: readonly PaidTool[] = TOOLS): boolean {
  const tool = tools.find((t) => t.name === p.tool);
  if (!tool || p.plan !== tool.plan || !inRange(tool, p.usdMonth) || wrongKind(p.quote) || (!p.billed && tool.shows)) return false;
  const amounts = [...p.quote.matchAll(new RegExp(AMOUNT, "g"))].map((m) => Number(m[1]));
  const age = now.getTime() - Date.parse(p.fetchedAt);
  return amounts.includes(p.usdMonth) && new RegExp(`(?<![\\w+-])${esc(p.plan)}(?![\\w+-])`).test(p.quote) && age >= -60_000 && age <= PRICE_MAX_AGE_MS && /^https:\/\//.test(p.url);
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
