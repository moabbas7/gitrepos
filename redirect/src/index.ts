/**
 * gitrepos redirect Worker. It owns the old addresses and sends them to the one canonical host:
 *   - gitrepos.gitrepos.workers.dev (this Worker is named "gitrepos", so it owns that hostname)
 *   - www.gitrepos.dpdns.org (Custom Domain, redirect/wrangler.jsonc)
 * Every request, static files included, gets a 301 to the same path and query on the site.
 * The site itself is the "gitrepos-site" Worker (../wrangler.jsonc). Deployed by the hourly workflow
 * only after the site answers on the new domain, so the old address never stops working.
 */
export const CANONICAL_ORIGIN = "https://gitrepos.dpdns.org";

/** Same path and query on the canonical host. */
export function redirectTarget(requestUrl: string, origin: string = CANONICAL_ORIGIN): string {
  const u = new URL(requestUrl);
  return `${origin.replace(/\/$/, "")}${u.pathname}${u.search}`;
}

export function redirectResponse(requestUrl: string): Response {
  return new Response(null, {
    status: 301,
    headers: { location: redirectTarget(requestUrl), "cache-control": "public, max-age=86400" },
  });
}

const worker = {
  fetch(req: Request): Response {
    return redirectResponse(req.url);
  },
};
export default worker;
