/**
 * /latest visits around each post, from Cloudflare Web Analytics (GraphQL). Optional: needs
 * CF_ANALYTICS_TOKEN with Account -> Account Analytics -> Read. Only reported, never scored, because
 * several posts share a day.
 */
import type { LearnPost } from "./types";

const HOUR = 3_600_000;
const URL = "https://api.cloudflare.com/client/v4/graphql";
/** Values are written into the query: a JSON string is a valid GraphQL string. */
const query = (account: string, host: string, from: string, to: string) =>
  `{ viewer { accounts(filter: { accountTag: ${JSON.stringify(account)} }) {
    rumPageloadEventsAdaptiveGroups(limit: 1000, filter: { requestPath: "/latest", requestHost: ${JSON.stringify(host)}, datetime_geq: ${JSON.stringify(from)}, datetime_leq: ${JSON.stringify(to)} }) {
      sum { visits } dimensions { datetimeHour } } } } }`;

/** Visits per UTC hour (ms -> visits) over the last 7 days. */
export async function latestVisits(o: { account: string; token: string; host: string; now: Date; fetchImpl?: typeof fetch }): Promise<Map<number, number>> {
  const res = await (o.fetchImpl ?? fetch)(URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${o.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: query(o.account, o.host, new Date(o.now.getTime() - 7 * 24 * HOUR).toISOString(), o.now.toISOString()) }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await res.json().catch(() => null)) as { data?: { viewer?: { accounts?: { rumPageloadEventsAdaptiveGroups?: { sum: { visits: number }; dimensions: { datetimeHour: string } }[] }[] } }; errors?: { message: string }[] | null } | null;
  if (!res.ok || j?.errors?.length) throw new Error(`Cloudflare analytics HTTP ${res.status}${j?.errors?.length ? `: ${j.errors[0].message}` : ""}`.slice(0, 200));
  const groups = j?.data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups;
  if (!groups) throw new Error("Cloudflare analytics returned no data");
  return new Map(groups.map((g) => [Date.parse(g.dimensions.datetimeHour), g.sum.visits]));
}

export interface VisitsAround {
  postId: string;
  after: number;
  /** Average of the same 3 hours on the other days. */
  usual: number;
}

/** Visits in the 3 full hours after each Instagram post of the last 6 days. */
export function visitsAround(posts: readonly LearnPost[], hours: ReadonlyMap<number, number>, now: Date): VisitsAround[] {
  const sum = (from: number) => [0, 1, 2].reduce((n, h) => n + (hours.get(from + h * HOUR) ?? 0), 0);
  const first = now.getTime() - 7 * 24 * HOUR;
  return posts
    .filter((p) => p.platform === "instagram" && p.type !== "story")
    .flatMap((p) => {
      const from = Math.ceil(Date.parse(p.sentAt) / HOUR) * HOUR;
      if (from < now.getTime() - 6 * 24 * HOUR || from + 3 * HOUR > now.getTime()) return [];
      const others: number[] = [];
      for (let d = -7; d <= 7; d++) {
        const t = from + d * 24 * HOUR;
        if (d !== 0 && t >= first && t + 3 * HOUR <= now.getTime()) others.push(sum(t));
      }
      return others.length ? [{ postId: p.postId, after: sum(from), usual: Math.round((others.reduce((a, b) => a + b, 0) / others.length) * 10) / 10 }] : [];
    });
}
