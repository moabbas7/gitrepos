/**
 * Compact star history for page payloads (shared by the server page and the client chart):
 * [days since `start`, total stars] instead of {date, stars} objects. Pure; unit-tested.
 */
export interface StarPoint {
  date: string; // YYYY-MM-DD
  stars: number;
}

export type CompactHistory = { start: string; points: [number, number][] };

const DAY = 86_400_000;

export function compactHistory(points: readonly StarPoint[]): CompactHistory {
  const start = points[0]?.date ?? "1970-01-01";
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return { start, points: points.map((p) => [Math.round((Date.parse(`${p.date}T00:00:00Z`) - t0) / DAY), p.stars]) };
}

export function expandHistory(h: CompactHistory): StarPoint[] {
  const t0 = Date.parse(`${h.start}T00:00:00Z`);
  return h.points.map(([d, stars]) => ({ date: new Date(t0 + d * DAY).toISOString().slice(0, 10), stars }));
}
