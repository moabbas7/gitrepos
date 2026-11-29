import type { SpamSignals } from "../jobs/lib/spam";
import { NOW } from "./helpers";

const DAY = 86_400_000;
export const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();

/** An ordinary, established repo: scores 0. Override fields to add signals. */
export function signals(over: Partial<SpamSignals> = {}): SpamSignals {
  return {
    name: "fast-db",
    description: "An embedded database",
    topics: ["database"],
    stars: 2000,
    createdAt: daysAgo(400),
    ownerCreatedAt: daysAgo(2000),
    ownerRepos: 25,
    diskUsageKb: 5000,
    releases: [],
    forkOwners: [],
    stargazers: [],
    ...over,
  };
}
