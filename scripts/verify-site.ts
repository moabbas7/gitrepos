/**
 * After a deploy: wait until the site answers on its canonical domain with this build's
 * /status.json. The hourly workflow deploys the redirect Worker (redirect/) only when this passes,
 * so the old workers.dev address keeps serving the site until the new domain demonstrably works
 * (the first deploy of a Custom Domain also waits for DNS + the certificate).
 *   tsx scripts/verify-site.ts [--timeout 240]
 * Reads public/status.json (written by emit-static). Exits 1 if the domain never matches.
 */
import { appendFileSync, readFileSync } from "node:fs";

const arg = (name: string, def: number) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const timeoutS = arg("--timeout", 240);
const local = JSON.parse(readFileSync("public/status.json", "utf8")) as { site: string; rankedAt: string | null };
const url = `${local.site.replace(/\/$/, "")}/status.json`;
const summary = (line: string) => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);

async function main() {
  const deadline = Date.now() + timeoutS * 1000;
  let last = "";
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${url}?t=${Date.now()}`, { cache: "no-store", redirect: "manual", headers: { "User-Agent": "gitrepos-deploy-check" } });
      const body = await res.text();
      if (res.status !== 200) last = `HTTP ${res.status}`;
      else {
        const live = JSON.parse(body) as { rankedAt?: string | null };
        if (live.rankedAt === local.rankedAt) {
          console.log(`[verify-site] ${url} serves this build (rankedAt ${local.rankedAt}) after ${attempt} attempt(s)`);
          summary(`✅ Live on ${local.site} (rankedAt ${local.rankedAt})`);
          return;
        }
        last = `rankedAt ${live.rankedAt} (want ${local.rankedAt})`;
      }
    } catch (e) {
      last = `fetch failed: ${(e as Error).message}${(e as { cause?: Error }).cause ? ` (${(e as { cause?: Error }).cause!.message})` : ""}`;
    }
    if (Date.now() >= deadline) break;
    console.log(`[verify-site] attempt ${attempt}: ${last}; retrying`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const msg = `${url} did not serve this build within ${timeoutS}s (${last}). The redirect Worker was not deployed, so the old address still serves the site.`;
  console.log(`::error title=Site not live on its domain::${msg}`);
  summary(`❌ ${msg}`);
  process.exitCode = 1;
}

main();
