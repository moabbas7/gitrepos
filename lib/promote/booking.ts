/**
 * /promote booking (launch version: no payments, no backend). Everything here is pure and runs in
 * the browser; I/O (fetch) is injected so it can be unit-tested.
 *
 * Flow: pick a package → paste a URL → checkRepo()/checkSponsorUrl() → bookingMessage() → the
 * visitor copies it and opens our Instagram DMs. We confirm by DM and only then take payment.
 */
import { INSTAGRAM_HANDLE } from "@/lib/site";
import { BANNER_TEXT_MAX } from "./config";
import { DEFAULT_CURRENCY, priceLabel, type Currency, type PackageId } from "./currency";
import { hashName, parseRepoRef } from "@/lib/site-data/repo-ref";

/** Shown on /promote and in the booking flow (wording agreed with the owner). */
export const PAYMENT_NOTE = "We confirm your slot by DM first; you only pay once we've approved your repo.";

export const INSTAGRAM_DM_URL = `https://ig.me/m/${INSTAGRAM_HANDLE}`;

export type { PackageId };

export interface PromotePackage {
  id: PackageId;
  name: string;
  /** How the DM names it, before the price, e.g. "Instagram Reel" → "Instagram Reel ($5)". */
  dmName: string;
  /** Period added to the DM price, e.g. "7 days" → "($39 / 7 days)". */
  dmPer: string | null;
  per: string;
  summary: string;
  includes: string[];
  /** "repo": a public GitHub repository (checked); "url": any https URL. */
  needs: "repo" | "url";
  recommended?: boolean;
}

export const PACKAGES: readonly PromotePackage[] = [
  {
    id: "story",
    name: "Instagram Story",
    dmName: "Instagram Story",
    dmPer: null,
    per: "live 24 hours",
    summary: "A Story on @" + INSTAGRAM_HANDLE + " about your repo, with a link sticker straight to it.",
    includes: ["Story designed from your repo and README", "Link sticker to your GitHub repo", "Live for 24 hours"],
    needs: "repo",
  },
  {
    id: "reel",
    name: "Instagram Reel",
    dmName: "Instagram Reel",
    dmPer: null,
    per: "permanent",
    summary: "A short Reel made from your repo and README, posted to @" + INSTAGRAM_HANDLE + " and kept on the profile.",
    includes: ["Reel made from your repo, README and demo", "Repo link in the caption", "Stays on our profile"],
    needs: "repo",
    recommended: true,
  },
  {
    id: "sponsor",
    name: "Website sponsor",
    dmName: "website sidebar sponsor slot",
    dmPer: "7 days",
    per: "7 days",
    summary: "Your card at the top of the sidebar on the home page and every repository page, labelled Sponsored.",
    includes: ["Name, one line of text and optional logo", "Home page and every repo page", "Runs for 7 days, one sponsor at a time"],
    needs: "url",
  },
  {
    id: "banner",
    name: "Top banner sponsor",
    dmName: "top banner sponsor slot",
    dmPer: "month",
    per: "1 month",
    summary: "Your name and one line in the bar above the header on every page of GitRepos, labelled Sponsored.",
    includes: [`Name, one line (up to ${BANNER_TEXT_MAX} characters) and optional logo`, "Every page on the site", "Runs for 1 month, one sponsor at a time"],
    needs: "url",
  },
];

/** The DM label with the price in the visitor's currency, e.g. "website sidebar sponsor slot (£39 / 7 days)". */
export function packageLabel(id: PackageId, cur: Currency = DEFAULT_CURRENCY): string {
  const p = packageById(id);
  return `${p.dmName} (${priceLabel(id, cur)}${p.dmPer ? ` / ${p.dmPer}` : ""})`;
}

export const packageById = (id: PackageId): PromotePackage => PACKAGES.find((p) => p.id === id) ?? PACKAGES[0];

/** First path segments on github.com that are site pages, not users or organisations. */
const RESERVED_OWNERS = new Set([
  "about", "apps", "collections", "customer-stories", "enterprise", "events", "explore", "features", "issues", "login",
  "marketplace", "new", "notifications", "orgs", "organizations", "pricing", "pulls", "search", "security", "settings",
  "site", "sponsors", "topics", "trending",
]);

/** Parses a GitHub repository link; null for anything that isn't `github.com/<owner>/<repo>`. */
export function parseRepoUrl(input: string): { owner: string; name: string } | null {
  const s = input.trim();
  // Only github.com links or a bare owner/name (no other hosts, no gists).
  if (/^(https?:\/\/)?[^/\s]+\.[^/\s]+\//i.test(s) && !/^(https?:\/\/)?(www\.)?github\.com\//i.test(s)) return null;
  const r = parseRepoRef(s);
  if (!r || RESERVED_OWNERS.has(r.owner.toLowerCase())) return null;
  return r;
}

/** Any https URL with a real host name (sponsor slot). Returns the normalised href. */
export function parseSponsorUrl(input: string): string | null {
  const s = input.trim();
  if (!s || s.length > 500) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname)) return null;
  return u.href;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Loads /hidden.json (hashed names of blocklisted and spam-hidden repos). Caches success only. */
export function hiddenLoader(fetchFn: FetchFn, url = "/hidden.json"): () => Promise<ReadonlySet<string>> {
  let cached: ReadonlySet<string> | null = null;
  return async () => {
    if (cached) return cached;
    const res = await fetchFn(url);
    if (!res.ok) throw new Error(`hidden.json ${res.status}`);
    const body = (await res.json()) as { h?: unknown };
    if (!Array.isArray(body.h)) throw new Error("hidden.json malformed");
    cached = new Set(body.h.filter((x): x is string => typeof x === "string"));
    return cached;
  };
}

export type CheckResult =
  | { ok: true; url: string; verified: true }
  | { ok: true; url: string; verified: false; note: string }
  | { ok: false; reason: string };

export const MESSAGES = {
  badRepoUrl: "That doesn't look like a GitHub repository link. Paste it like https://github.com/owner/repo.",
  badSponsorUrl: "Please paste a full https:// link, like https://example.com.",
  checkUnavailable: "We couldn't run our check just now. Please try again in a moment.",
  hidden: "Sorry, we can't promote this repository. It doesn't meet our content rules.",
  notFound: (r: string) => `We couldn't find a public repository at github.com/${r}. Check the link and make sure the repo is public.`,
  empty: "This repository looks empty. Push some code and a README first, then book again.",
  unavailable: "GitHub has disabled or blocked this repository, so we can't promote it.",
  unverified: "GitHub's rate limit stopped our check for now. You can still book: we'll check the repo by hand before you pay.",
  offline: "We couldn't reach GitHub to check the repo. You can still book: we'll check it by hand before you pay.",
} as const;

/**
 * Checks a repository for the Story/Reel packages:
 *  1. it parses as a github.com repo link;
 *  2. it isn't hidden (blocklisted or spam), from the build's /hidden.json, which fails closed;
 *  3. GitHub's public API says it exists, is public and isn't empty; the canonical name (after a
 *     rename) is checked against the hidden list too.
 * A GitHub rate limit or network error doesn't block booking: the result is `verified: false`
 * and the DM says so, since we check every repo by hand before taking payment anyway.
 */
export async function checkRepo(input: string, deps: { fetch: FetchFn; loadHidden: () => Promise<ReadonlySet<string>> }): Promise<CheckResult> {
  const ref = parseRepoUrl(input);
  if (!ref) return { ok: false, reason: MESSAGES.badRepoUrl };
  const given = `${ref.owner}/${ref.name}`;

  let hidden: ReadonlySet<string>;
  try {
    hidden = await deps.loadHidden();
  } catch {
    return { ok: false, reason: MESSAGES.checkUnavailable };
  }
  if (hidden.has(await hashName(given))) return { ok: false, reason: MESSAGES.hidden };

  let res: Response;
  try {
    res = await deps.fetch(`https://api.github.com/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
  } catch {
    return { ok: true, url: `https://github.com/${given}`, verified: false, note: MESSAGES.offline };
  }

  if (res.status === 404) return { ok: false, reason: MESSAGES.notFound(given) };
  if (res.status === 451) return { ok: false, reason: MESSAGES.unavailable };
  if (!res.ok) {
    const limited = res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
    return { ok: true, url: `https://github.com/${given}`, verified: false, note: limited ? MESSAGES.unverified : MESSAGES.offline };
  }

  let repo: { full_name?: unknown; private?: unknown; size?: unknown; disabled?: unknown };
  try {
    repo = (await res.json()) as typeof repo;
  } catch {
    return { ok: true, url: `https://github.com/${given}`, verified: false, note: MESSAGES.offline };
  }
  const fullName = typeof repo.full_name === "string" && parseRepoRef(repo.full_name) ? repo.full_name : given;
  if (fullName.toLowerCase() !== given.toLowerCase() && hidden.has(await hashName(fullName))) return { ok: false, reason: MESSAGES.hidden };
  if (repo.private === true) return { ok: false, reason: MESSAGES.notFound(given) };
  if (repo.disabled === true) return { ok: false, reason: MESSAGES.unavailable };
  if (repo.size === 0) return { ok: false, reason: MESSAGES.empty };
  return { ok: true, url: `https://github.com/${fullName}`, verified: true };
}

/** Checks a sponsor link: any https URL; a GitHub repo link must not be hidden. No API call. */
export async function checkSponsorUrl(input: string, deps: { loadHidden: () => Promise<ReadonlySet<string>> }): Promise<CheckResult> {
  const href = parseSponsorUrl(input);
  if (!href) return { ok: false, reason: MESSAGES.badSponsorUrl };
  const u = new URL(href);
  if (/^(www\.)?github\.com$/i.test(u.hostname)) {
    const ref = parseRepoRef(u.pathname.slice(1));
    if (ref) {
      let hidden: ReadonlySet<string>;
      try {
        hidden = await deps.loadHidden();
      } catch {
        return { ok: false, reason: MESSAGES.checkUnavailable };
      }
      if (hidden.has(await hashName(`${ref.owner}/${ref.name}`))) return { ok: false, reason: MESSAGES.hidden };
    }
  }
  return { ok: true, url: href, verified: true };
}

/** The DM text the visitor copies into Instagram. Short, and never includes anything personal. */
export function bookingMessage(pkg: PackageId, url: string, verified = true, cur: Currency = DEFAULT_CURRENCY): string {
  const p = packageById(pkg);
  const lines = [`Hi @${INSTAGRAM_HANDLE}! I'd like to book the ${packageLabel(pkg, cur)}.`, `${p.needs === "repo" ? "Repo" : "Link"}: ${url}`];
  if (!verified) lines.push("(The site couldn't verify the repo with GitHub, please check it by hand.)");
  return lines.join("\n");
}
