import { describe, expect, it } from "vitest";
import pricesJson from "@/config/prices.json";
import {
  CURRENCY_STORAGE_KEY,
  currencyForCountry,
  currencyForTimeZone,
  detectCurrency,
  formatPrice,
  parseTrace,
  TRACE_URL,
  validatePrices,
} from "@/lib/promote/currency";

describe("country → currency", () => {
  it("GBP for the UK and Crown dependencies", () => {
    for (const cc of ["GB", "UK", "JE", "GG", "IM", "GI", "gb", " gb "]) expect(currencyForCountry(cc), cc).toBe("GBP");
  });
  it("EUR for the rest of Europe (eurozone and beyond)", () => {
    for (const cc of ["DE", "FR", "IE", "ES", "IT", "NL", "CH", "NO", "IS", "PL", "SE", "DK", "CZ", "HU", "RO", "RS", "BA", "AL", "UA", "MD", "TR", "MC", "VA", "XK", "EU", "de"])
      expect(currencyForCountry(cc), cc).toBe("EUR");
  });
  it("USD everywhere else", () => {
    for (const cc of ["US", "CA", "IN", "BR", "JP", "AU", "NG", "GE", "KZ", "IL"]) expect(currencyForCountry(cc), cc).toBe("USD");
  });
  it("unknown → null, so the next fallback runs", () => {
    for (const cc of ["", "XX", "T1", "USA", "1A", null, undefined]) expect(currencyForCountry(cc), String(cc)).toBeNull();
  });
});

describe("time zone → currency (fallback)", () => {
  it("maps UK, European and other zones", () => {
    expect(currencyForTimeZone("Europe/London")).toBe("GBP");
    expect(currencyForTimeZone("Europe/Jersey")).toBe("GBP");
    expect(currencyForTimeZone("Europe/Gibraltar")).toBe("GBP");
    for (const z of ["Europe/Berlin", "Europe/Dublin", "Europe/Zurich", "Europe/Kyiv", "Europe/Istanbul", "Atlantic/Canary", "Atlantic/Reykjavik", "Asia/Nicosia"])
      expect(currencyForTimeZone(z), z).toBe("EUR");
    for (const z of ["America/New_York", "Asia/Tokyo", "Australia/Sydney", "UTC", "Asia/Tbilisi"]) expect(currencyForTimeZone(z), z).toBe("USD");
  });
  it("no time zone → null", () => {
    expect(currencyForTimeZone("")).toBeNull();
    expect(currencyForTimeZone(undefined)).toBeNull();
  });
});

describe("parseTrace", () => {
  const body = (loc: string) => `fl=123\nh=gitrepos.dpdns.org\nip=203.0.113.9\nts=1765000000.1\nvisit_scheme=https\nloc=${loc}\ntls=TLSv1.3\n`;
  it("reads loc=XX", () => {
    expect(parseTrace(body("GB"))).toBe("GB");
    expect(parseTrace(body("de"))).toBe("DE");
    expect(parseTrace("loc=FR")).toBe("FR");
  });
  it("null when missing or malformed", () => {
    expect(parseTrace("fl=1\nh=x\n")).toBeNull();
    expect(parseTrace("<!doctype html><title>404</title>")).toBeNull();
    expect(parseTrace("loc=USA")).toBeNull();
  });
});

function memStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { map: m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}
const trace = (loc: string) => async () => new Response(`h=x\nloc=${loc}\n`, { status: 200 });

describe("detectCurrency", () => {
  it("uses the cached currency without a request", async () => {
    let calls = 0;
    const storage = memStorage({ [CURRENCY_STORAGE_KEY]: "EUR" });
    const cur = await detectCurrency({ fetch: async () => (calls++, new Response("loc=US")), timeZone: () => "America/New_York", storage });
    expect(cur).toBe("EUR");
    expect(calls).toBe(0);
  });

  it("uses Cloudflare's trace country first, and caches it", async () => {
    const urls: string[] = [];
    const storage = memStorage();
    const cur = await detectCurrency({
      fetch: async (u) => (urls.push(u), new Response("loc=GB\n")),
      timeZone: () => "America/New_York",
      storage,
    });
    expect(cur).toBe("GBP");
    expect(urls).toEqual([TRACE_URL]);
    expect(storage.map.get(CURRENCY_STORAGE_KEY)).toBe("GBP");
    expect(await detectCurrency({ fetch: trace("US"), timeZone: () => "Europe/Paris", storage: memStorage() })).toBe("USD");
  });

  it("falls back to the time zone when the trace fails", async () => {
    expect(await detectCurrency({ fetch: async () => new Response("nope", { status: 404 }), timeZone: () => "Europe/Paris", storage: memStorage() })).toBe("EUR");
    const offline = async (): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    };
    expect(await detectCurrency({ fetch: offline, timeZone: () => "Europe/London", storage: memStorage() })).toBe("GBP");
    expect(await detectCurrency({ fetch: trace("XX"), timeZone: () => "Europe/Berlin", storage: memStorage() })).toBe("EUR");
    expect(await detectCurrency({ fetch: null, timeZone: () => "Asia/Tokyo", storage: memStorage() })).toBe("USD");
  });

  it("times out a hanging trace and falls back", async () => {
    const hang = (_u: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    expect(await detectCurrency({ fetch: hang, timeZone: () => "Europe/Rome", storage: memStorage(), timeoutMs: 20 })).toBe("EUR");
  });

  it("ends at USD when nothing is known", async () => {
    expect(await detectCurrency({ fetch: async () => new Response("", { status: 500 }), timeZone: () => undefined, storage: memStorage() })).toBe("USD");
    expect(
      await detectCurrency({
        fetch: null,
        timeZone: () => {
          throw new Error("no Intl");
        },
        storage: null,
      }),
    ).toBe("USD");
  });

  it("ignores an invalid cached value and survives storage that throws", async () => {
    expect(await detectCurrency({ fetch: trace("DE"), storage: memStorage({ [CURRENCY_STORAGE_KEY]: "JPY" }) })).toBe("EUR");
    const broken = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceeded");
      },
    };
    expect(await detectCurrency({ fetch: trace("GB"), storage: broken })).toBe("GBP");
  });
});

describe("formatPrice", () => {
  it("is deterministic, with no locale", () => {
    expect(formatPrice(2.99, "USD")).toBe("$2.99");
    expect(formatPrice(5, "GBP")).toBe("£5");
    expect(formatPrice(200, "EUR")).toBe("€200");
    expect(formatPrice(2.5, "USD")).toBe("$2.50");
    expect(formatPrice(1200, "USD")).toBe("$1,200");
  });
});

describe("prices config", () => {
  it("the committed config/prices.json is valid", () => {
    expect(validatePrices(pricesJson).errors).toEqual([]);
  });

  it("rejects a missing package or currency and bad numbers", () => {
    const good = structuredClone(pricesJson) as { packages: Record<string, Record<string, unknown>> };
    const noEur = structuredClone(good);
    delete noEur.packages.banner.EUR;
    expect(validatePrices(noEur)).toEqual({ prices: null, errors: ["packages.banner.EUR is missing"] });

    const bad = structuredClone(good);
    bad.packages.story.GBP = { price: -1, was: 0, checkout: "https://checkout.dodopayments.com/buy/pdt_x" };
    delete bad.packages.reel;
    expect(validatePrices(bad).errors).toEqual([
      "packages.story.GBP.price must be a positive number",
      "packages.story.GBP.was must be a positive number or null",
      "packages.reel is missing",
    ]);
    expect(validatePrices({}).errors).toEqual(["`packages` must be an object"]);
  });

  it("requires a Dodo checkout link for every package and currency", () => {
    const good = structuredClone(pricesJson) as { packages: Record<string, Record<string, Record<string, unknown>>> };
    const missing = structuredClone(good);
    delete missing.packages.sponsor.USD.checkout;
    expect(validatePrices(missing).errors).toEqual([
      "packages.sponsor.USD.checkout must be a link starting with https://checkout.dodopayments.com/buy/pdt_",
    ]);

    const wrongHost = structuredClone(good);
    wrongHost.packages.banner.GBP.checkout = "https://example.com/buy/pdt_x";
    expect(validatePrices(wrongHost).errors).toEqual([
      "packages.banner.GBP.checkout must be a link starting with https://checkout.dodopayments.com/buy/pdt_",
    ]);
  });
});
