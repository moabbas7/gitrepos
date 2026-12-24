/** The repos on the competitor's public trending page, once a day, if its robots.txt allows it. */

export class SiteError extends Error {
  /** A fixed code for /health: robots | http_<status> | network | page_changed */
  constructor(readonly code: string) {
    super(code);
  }
}

/** robots.txt (RFC 9309): the group naming us, else `*`; the longest matching rule wins, Allow on a tie. */
export function robotsAllows(txt: string, agent: string, path: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let open = false;
  for (const line of txt.split(/\r?\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(line.replace(/#.*$/, ""));
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "user-agent") {
      if (!open) groups.push({ agents: [], rules: [] });
      groups.at(-1)!.agents.push(m[2].toLowerCase());
      open = true;
    } else if (key === "allow" || key === "disallow") {
      open = false;
      if (m[2]) groups.at(-1)?.rules.push({ allow: key === "allow", path: m[2] });
    }
  }
  const product = agent.split(/[/\s]/)[0].toLowerCase();
  const mine = groups.filter((g) => g.agents.includes(product));
  const rules = (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  const matches = (p: string) => new RegExp(`^${p.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\$(?!$)/g, "\\$")}`).test(path);
  const hit = rules.filter((r) => matches(r.path)).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow))[0];
  return hit?.allow ?? true;
}

/** Lower-cased owner/name in page order, from the page's ItemList structured data. */
export function trendingRepos(html: string): string[] {
  const out: string[] = [];
  const visit = (o: unknown) => {
    if (Array.isArray(o)) return o.forEach(visit);
    if (!o || typeof o !== "object") return;
    const j = o as Record<string, unknown>;
    if (j["@type"] === "ItemList" && Array.isArray(j.itemListElement))
      for (const i of j.itemListElement as { name?: unknown }[]) if (typeof i?.name === "string" && /^[\w.-]+\/[\w.-]+$/.test(i.name)) out.push(i.name.toLowerCase());
    Object.values(j).forEach(visit);
  };
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      visit(JSON.parse(m[1]));
    } catch {
      // not ours to fix
    }
  }
  return [...new Set(out)].slice(0, 50);
}

export async function readSite(url: string, agent: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const get = async (u: string) => {
    try {
      return await fetchImpl(u, { headers: { "User-Agent": agent }, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new SiteError("network");
    }
  };
  const { pathname, search } = new URL(url);
  const robots = await get(new URL("/robots.txt", url).href);
  // No robots.txt (4xx) allows everything; a server error means "don't".
  if (robots.status >= 500 || (robots.ok && !robotsAllows(await robots.text(), agent, pathname + search))) throw new SiteError("robots");
  const page = await get(url);
  if (!page.ok) throw new SiteError(`http_${page.status}`);
  const repos = trendingRepos(await page.text());
  if (!repos.length) throw new SiteError("page_changed");
  return repos;
}
