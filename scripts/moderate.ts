/**
 * Manual moderation (repo_blocklist):
 *   npm run hide   -- owner/name --reason "malware lure"   hide everywhere at the next build
 *   npm run allow  -- owner/name --reason "false positive" keep visible despite the spam guard
 *   npm run unhide -- owner/name                           remove the entry (hide or allow)
 *   npx tsx scripts/moderate.ts list
 * Accepts owner/name or a GitHub URL. Uses the remote D1 when the Cloudflare env vars are set
 * (CI, or a local .env.local), otherwise the local D1. Logged to job_runs as "moderate".
 * The site changes at the next deploy: the hide-repo workflow dispatches a deploy-only run.
 */
import { normalizeRepoRef } from "@/lib/site-data/hidden";
import { main } from "../jobs/lib/job-run";

export type ModerationCommand =
  | { action: "hide" | "allow"; repo: string; reason: string }
  | { action: "unhide"; repo: string }
  | { action: "list" };

/** Parses argv (after the script path). Throws a readable error on bad input. */
export function parseModerationArgs(argv: readonly string[]): ModerationCommand {
  const [action, ref, ...rest] = argv;
  if (action === "list") return { action };
  if (action !== "hide" && action !== "allow" && action !== "unhide") {
    throw new Error(`usage: moderate.ts hide|allow|unhide <owner/name> [--reason "…"] | list (got "${action ?? ""}")`);
  }
  const repo = normalizeRepoRef(ref ?? "");
  if (!repo) throw new Error(`not a GitHub repo: "${ref ?? ""}" (use owner/name or https://github.com/owner/name)`);
  if (action === "unhide") return { action, repo };
  const i = rest.indexOf("--reason");
  const inline = rest.find((a) => a.startsWith("--reason="))?.slice("--reason=".length);
  const reason = (inline ?? (i >= 0 ? rest[i + 1] : undefined) ?? "").trim();
  return { action, repo, reason: reason || (action === "hide" ? "hidden by hand" : "allowed by hand") };
}

if (process.argv[1]?.includes("moderate")) {
  let cmd: ModerationCommand;
  try {
    cmd = parseModerationArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  main("moderate", async (ctx) => {
    if (cmd.action === "list") {
      const rows = await ctx.db.all<{ full_name: string; action: string; reason: string; created_at: string }>(
        "SELECT full_name, action, reason, created_at FROM repo_blocklist ORDER BY created_at DESC",
      );
      for (const r of rows) ctx.log(`${r.action.padEnd(5)} ${r.full_name}  (${r.created_at}) ${r.reason}`);
      ctx.log(`${rows.length} entr${rows.length === 1 ? "y" : "ies"}`);
      ctx.setStatus("skipped");
      return;
    }
    // One-row writes that must never be throttled by the daily write budget: unbudgeted connection.
    const db = ctx.jobDb.ops;
    const row = await db.first<{ id: number }>("SELECT id FROM repos WHERE full_name = ?", [cmd.repo]);
    if (cmd.action === "unhide") {
      const r = await db.run("DELETE FROM repo_blocklist WHERE full_name = ? OR (repo_id IS NOT NULL AND repo_id = ?)", [cmd.repo, row?.id ?? null]);
      ctx.log(r.changes ? `removed ${cmd.repo} from the blocklist` : `${cmd.repo} was not on the blocklist`);
      Object.assign(ctx.meta, { action: cmd.action, repo: cmd.repo, changed: r.changes });
      return;
    }
    await db.run(
      `INSERT INTO repo_blocklist (full_name, repo_id, action, reason, source, created_at) VALUES (?, ?, ?, ?, 'manual', ?)
       ON CONFLICT (full_name) DO UPDATE SET repo_id = COALESCE(excluded.repo_id, repo_blocklist.repo_id),
         action = excluded.action, reason = excluded.reason, created_at = excluded.created_at`,
      [cmd.repo, row?.id ?? null, cmd.action, cmd.reason, new Date().toISOString()],
    );
    ctx.log(`${cmd.action === "hide" ? "hidden" : "allowed"}: ${cmd.repo}${row ? ` (id ${row.id})` : " (not tracked yet; matched by name)"} — ${cmd.reason}`);
    ctx.log("The site changes at the next deploy (the hide-repo workflow starts one).");
    Object.assign(ctx.meta, { action: cmd.action, repo: cmd.repo, repoId: row?.id ?? null });
  });
}
