/**
 * Localised prices for /promote and the top banner. Pure (unit-tested); the browser glue is in
 * lib/promote/use-currency.ts.
 *
 * Pages are prerendered with USD. In the browser we pick the visitor's currency:
 *   1. sessionStorage (one lookup per tab session),
 *   2. Cloudflare's /cdn-cgi/trace on our own domain (`loc=XX`, the visitor's country),
 *   3. the browser's time zone,
 *   4. USD.
 * GBP for the UK and Crown dependencies, EUR for the rest of Europe, USD for everyone else.
 */
import pricesJson from "@/config/prices.json";

export const CURRENCIES = ["USD", "GBP", "EUR"] as const;
export type Currency = (typeof CURRENCIES)[number];
export const DEFAULT_CURRENCY: Currency = "USD";

export const PACKAGE_IDS = ["story", "reel", "sponsor", "banner"] as const;
export type PackageId = (typeof PACKAGE_IDS)[number];

export const isCurrency = (v: unknown): v is Currency => typeof v === "string" && (CURRENCIES as readonly string[]).includes(v);

/** UK, plus the Crown dependencies and Gibraltar (sterling or pegged to it). */
const GBP_COUNTRIES = new Set(["GB", "UK", "GG", "JE", "IM", "GI"]);

/** The rest of Europe (EU, EEA, Switzerland, the Balkans, Eastern Europe, microstates, `EU`). */
const EUR_COUNTRIES = new Set([
  "AD", "AL", "AT", "AX", "BA", "BE", "BG", "BY", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "EU", "FI", "FO", "FR", "GR",
  "HR", "HU", "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MC", "MD", "ME", "MK", "MT", "NL", "NO", "PL", "PT", "RO", "RS",
  "RU", "SE", "SI", "SJ", "SK", "SM", "TR", "UA", "VA", "XK",
]);

/** ISO 3166-1 alpha-2 country → currency. Unknown, empty or Cloudflare's XX/T1 → null. */
export function currencyForCountry(cc: string | null | undefined): Currency | null {
  const c = (cc ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || c === "XX" || c === "T1") return null;
  if (GBP_COUNTRIES.has(c)) return "GBP";
  if (EUR_COUNTRIES.has(c)) return "EUR";
  return "USD";
}

const GBP_ZONES = new Set(["Europe/London", "Europe/Belfast", "Europe/Jersey", "Europe/Guernsey", "Europe/Isle_of_Man", "Europe/Gibraltar", "GB", "GB-Eire"]);
const EUR_ZONES = new Set(["Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Azores", "Atlantic/Faroe", "Atlantic/Faeroe", "Atlantic/Reykjavik", "Arctic/Longyearbyen", "Asia/Nicosia", "Asia/Famagusta", "Iceland", "Eire", "Poland", "Portugal", "Turkey"]);

/** IANA time zone → currency (the fallback when the country is unknown). Unknown → null. */
export function currencyForTimeZone(tz: string | null | undefined): Currency | null {
  const z = (tz ?? "").trim();
  if (!z) return null;
  if (GBP_ZONES.has(z)) return "GBP";
  if (z.startsWith("Europe/") || EUR_ZONES.has(z)) return "EUR";
  return "USD";
}

/** The `loc=XX` country from a /cdn-cgi/trace body, or null. */
export function parseTrace(body: string): string | null {
  const m = /^loc=([A-Za-z]{2})\s*$/m.exec(body);
  return m ? m[1].toUpperCase() : null;
}

export const CURRENCY_STORAGE_KEY = "gr-currency";
export const TRACE_URL = "/cdn-cgi/trace";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

export interface DetectDeps {
  fetch?: FetchFn | null;
  /** e.g. () => Intl.DateTimeFormat().resolvedOptions().timeZone */
  timeZone?: (() => string | undefined) | null;
  storage?: KV | null;
  timeoutMs?: number;
}

async function countryFromTrace(fetchFn: FetchFn, timeoutMs: number): Promise<string | null> {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(TRACE_URL, { cache: "no-store", signal: ctl?.signal });
    if (!res.ok) return null;
    return parseTrace(await res.text());
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Never throws: any failure falls through to the next source, and finally to USD. */
export async function detectCurrency(deps: DetectDeps): Promise<Currency> {
  try {
    const saved = deps.storage?.getItem(CURRENCY_STORAGE_KEY);
    if (isCurrency(saved)) return saved;
  } catch {
    /* storage blocked */
  }
  let cur: Currency | null = null;
  if (deps.fetch) cur = currencyForCountry(await countryFromTrace(deps.fetch, deps.timeoutMs ?? 3000));
  if (!cur) {
    try {
      cur = currencyForTimeZone(deps.timeZone?.());
    } catch {
      cur = null;
    }
  }
  cur ??= DEFAULT_CURRENCY;
  try {
    deps.storage?.setItem(CURRENCY_STORAGE_KEY, cur);
  } catch {
    /* storage full or blocked */
  }
  return cur;
}

const SYMBOL: Record<Currency, string> = { USD: "$", GBP: "£", EUR: "€" };

/** Deterministic (no locale): $2.99, £200, €1,200. Whole amounts have no decimals. */
export function formatPrice(amount: number, cur: Currency): string {
  const fixed = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  const [int, dec] = fixed.split(".");
  return `${SYMBOL[cur]}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${dec ? `.${dec}` : ""}`;
}

export interface PriceEntry {
  price: number;
  was: number | null;
  /** Dodo Payments payment link for this package in this currency. */
  checkout: string;
}
export type Prices = Record<PackageId, Record<Currency, PriceEntry>>;

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

const CHECKOUT_PREFIX = "https://checkout.dodopayments.com/buy/pdt_";
const isCheckoutUrl = (v: unknown): v is string => typeof v === "string" && v.startsWith(CHECKOUT_PREFIX);

/** Validates config/prices.json: every package needs every currency, with positive numbers and a Dodo checkout link. */
export function validatePrices(raw: unknown): { prices: Prices | null; errors: string[] } {
  const pk = (raw as { packages?: unknown })?.packages as Record<string, unknown> | undefined;
  if (!pk || typeof pk !== "object") return { prices: null, errors: ["`packages` must be an object"] };
  const errors: string[] = [];
  const out = {} as Prices;
  for (const id of PACKAGE_IDS) {
    const row = pk[id] as Record<string, unknown> | undefined;
    if (!row || typeof row !== "object") {
      errors.push(`packages.${id} is missing`);
      continue;
    }
    out[id] = {} as Record<Currency, PriceEntry>;
    for (const c of CURRENCIES) {
      const e = row[c] as { price?: unknown; was?: unknown; checkout?: unknown } | undefined;
      const where = `packages.${id}.${c}`;
      if (!e || typeof e !== "object") {
        errors.push(`${where} is missing`);
        continue;
      }
      if (!positive(e.price)) errors.push(`${where}.price must be a positive number`);
      const was = e.was ?? null;
      if (was !== null && !positive(was)) errors.push(`${where}.was must be a positive number or null`);
      if (!isCheckoutUrl(e.checkout)) errors.push(`${where}.checkout must be a link starting with ${CHECKOUT_PREFIX}`);
      out[id][c] = { price: e.price as number, was: was as number | null, checkout: e.checkout as string };
    }
  }
  return errors.length ? { prices: null, errors } : { prices: out, errors };
}

function loadPrices(): Prices {
  const { prices, errors } = validatePrices(pricesJson);
  // A broken price file must fail the build (and `npm test`), never show a wrong price.
  if (!prices) throw new Error(`config/prices.json is invalid:\n${errors.join("\n")}`);
  return prices;
}

export const PRICES: Prices = loadPrices();

export const priceLabel = (pkg: PackageId, cur: Currency) => formatPrice(PRICES[pkg][cur].price, cur);
export const wasLabel = (pkg: PackageId, cur: Currency) => {
  const w = PRICES[pkg][cur].was;
  return w === null ? null : formatPrice(w, cur);
};

/** The Dodo Payments checkout link for a package in the visitor's currency. */
export const checkoutUrl = (pkg: PackageId, cur: Currency) => PRICES[pkg][cur].checkout;

/** Whether any currency has a struck-through old price for this package. */
export const hasWas = (pkg: PackageId) => CURRENCIES.some((c) => PRICES[pkg][c].was !== null);
