/**
 * Simulates one hour of pipeline change on the LOCAL D1, for build-churn measurements:
 * about 5% of repos gain a few stars (repos row + every ranking payload they appear in).
 *   npx tsx scripts/perturb.ts [--share=0.05] [--seed=1]
 * Refuses to run against the remote D1.
 */
import type { RepoCardData } from "@/lib/types";
import { hasRemoteD1 } from "../jobs/lib/config";
import { openJobDb } from "../jobs/lib/db";

const arg = (n: string, d: number) => Number(process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1] ?? d);

async function run() {
  if (hasRemoteD1()) throw new Error("perturb only runs against the local D1 (unset the Cloudflare env vars)");
  const share = arg("share", 0.05);
  const seed = arg("seed", 1);
  const { db, close } = await openJobDb();
  const ids = (await db.all<{ id: number }>("SELECT id FROM repos ORDER BY id")).map((r) => r.id);
  const every = Math.max(1, Math.round(1 / share));
  const delta = new Map(ids.filter((id, i) => (i + seed) % every === 0).map((id, i) => [id, 1 + ((i * 7 + seed) % 5)]));
  for (const [id, d] of delta) {
    await db.run("UPDATE repos SET stars = stars + ?, gained_24h = gained_24h + ?, gained_7d = gained_7d + ? WHERE id = ?", [d, d, d, id]);
  }
  const lists = await db.all<{ list_type: string; period: string; language: string; payload: string }>(
    "SELECT list_type, period, language, payload FROM rankings",
  );
  const stamp = new Date().toISOString();
  for (const l of lists) {
    const items = JSON.parse(l.payload) as RepoCardData[];
    let touched = false;
    for (const it of items) {
      const d = delta.get(it.id);
      if (d) {
        it.stars += d;
        it.gained += d;
        touched = true;
      }
    }
    await db.run("UPDATE rankings SET payload = ?, computed_at = ? WHERE list_type = ? AND period = ? AND language = ?", [
      touched ? JSON.stringify(items) : l.payload,
      stamp,
      l.list_type,
      l.period,
      l.language,
    ]);
  }
  console.log(`[perturb] ${delta.size} of ${ids.length} repos gained stars; ${lists.length} lists re-stamped`);
  await close();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
