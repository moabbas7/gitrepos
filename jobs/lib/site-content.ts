/**
 * What the site may show at this build, from D1: the page selection, the built repos, topics,
 * rankings and digests with every hidden repo removed (spam, review band, blocklist and the
 * keyword content filter). Used by scripts/build-snapshot.ts; tested end to end against SQLite.
 */
import { getReposByIds, listDigests, listHidden, listTopics, type Digest, type Ranking, type Topic } from "@/lib/db/public";
import type { Db } from "@/lib/db/types";
import { CONTENT_FILTER } from "@/lib/social/config";
import { filterHidden, siteFilter, topicFiltered, type HiddenSet } from "@/lib/site-data/hidden";
import { toSnapshotRepo } from "@/lib/site-data/snapshot-repo";
import type { SnapshotRepo } from "@/lib/site-data/types";
import { computePageSelection, type DbPageSelection } from "./pages";

export interface SiteContent {
  pages: DbPageSelection;
  repos: SnapshotRepo[];
  topics: Topic[];
  rankings: Ranking[];
  digests: Digest[];
  /** Everything hidden at this build (SQL + content filter): for exports, /latest and /hidden.json. */
  hidden: HiddenSet;
  contentFiltered: number;
  /** Ranking items removed because their repo is hidden. */
  removed: number;
}

export async function siteContent(db: Db, now: Date, opts: { maxFiles: number; maxPrebuilt: number; topicLimit?: number }): Promise<SiteContent> {
  const nowIso = now.toISOString();
  const pages = await computePageSelection(db, now, opts);
  const { selection } = pages;
  const [rows, allTopics, allDigests, sqlHidden] = await Promise.all([
    getReposByIds(db, selection.build),
    listTopics(db, opts.topicLimit ?? 300),
    listDigests(db),
    listHidden(db),
  ]);
  const order = new Map(selection.build.map((id, i) => [id, i]));
  const repos = rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!).map((r) => toSnapshotRepo(r, selection.reason.get(r.id)!, nowIso));

  // Hidden repos leave every list and digest at this build, even before the next rank run rewrites
  // the stored rankings (deploy-only rebuilds after a hide). Page selection already left
  // content-filtered repos out.
  const { hidden, contentFiltered } = siteFilter({
    hidden: sqlHidden,
    filtered: pages.filtered,
    allowed: pages.allowed,
    rankings: pages.rankings,
    digests: allDigests,
    filter: CONTENT_FILTER,
  });
  const visible = filterHidden({ rankings: pages.rankings, digests: allDigests, dailyExports: [] }, hidden);
  const topics = allTopics.filter((t) => !topicFiltered(t.topic, CONTENT_FILTER));
  return { pages, repos, topics, rankings: visible.rankings, digests: visible.digests, hidden, contentFiltered, removed: visible.removed };
}
