/**
 * Reel topics for the brief: gaining repos per theme, through the same spam guard, theme guardrails
 * and content filter as the carousels. Repos already used in a reel in the last 60 days are left out.
 */
import type { Db } from "@/lib/db/types";
import type { TopicIdea } from "@/lib/learning/brief";
import { baseText, clip, firstSentence } from "@/lib/social/copy";
import { CONTENT_FILTER } from "@/lib/social/config";
import { pickRepos } from "@/lib/social/select";
import { themeById } from "@/lib/social/themes";
import type { GitHub } from "./github";
import { gainingRows, themeCandidates } from "./social-data";

export const MAX_IDEAS = 5;
const REPEAT_DAYS = 60;

export async function reelIdeas(db: Db, gh: GitHub | null, now: Date, themes: readonly string[]): Promise<TopicIdea[]> {
  const rows = await gainingRows(db);
  const used = await db.all<{ repo_url: string }>("SELECT repo_url FROM reels_journal WHERE mode = 'live' AND repo_url IS NOT NULL AND date_uk >= ?", [new Date(now.getTime() - REPEAT_DAYS * 86_400_000).toISOString().slice(0, 10)]);
  const names = new Set(used.map((r) => /github\.com\/([^/]+\/[^/?#]+)/.exec(r.repo_url)?.[1].toLowerCase()));
  const exclude = new Set(rows.filter((r) => names.has(`${r.owner}/${r.name}`.toLowerCase())).map((r) => r.id));
  const memo = new Map<number, number>();
  const out: TopicIdea[] = [];
  for (const id of themes) {
    if (out.length >= MAX_IDEAS) break;
    const theme = themeById(id);
    if (!theme) continue;
    const set = await themeCandidates(rows, theme, {}, {}, gh, now, { pool: 8, exclude, memo });
    const [r] = pickRepos(set.candidates, { min: 1, max: 1, exclude, contentFilter: CONTENT_FILTER }).picked;
    if (!r) continue;
    exclude.add(r.id);
    out.push({ repo: `${r.owner}/${r.name}`, what: clip(firstSentence(baseText(r) ?? ""), 140).replace(/\.$/, ""), theme: id, gained7d: rows.find((x) => x.id === r.id)!.gained_7d });
  }
  return out;
}
