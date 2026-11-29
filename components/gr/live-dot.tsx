"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/** /status.json, written by scripts/emit-static.tsx on every build. */
export interface SiteStatus {
  rankedAt: string | null;
  builtAt: string;
  trackingSince: string | null;
}

const HOUR = 3_600_000;
export const DELAYED_AFTER_MS = 2 * HOUR;
export const STALE_AFTER_MS = 6 * HOUR;

export function ago(iso: string, now: number): string {
  const mins = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

export type Freshness =
  | { state: "unknown" } // not loaded yet, or /status.json unavailable
  | { state: "fresh" | "delayed" | "stale"; text: string; iso: string };

/** Pure (unit-tested): how honest the "updated" line can be, given the data's age. */
export function freshness(rankedAt: string | null | undefined, now: number): Freshness {
  const t = rankedAt ? Date.parse(rankedAt) : NaN;
  if (!rankedAt || !Number.isFinite(t)) return { state: "unknown" };
  const age = now - t;
  const when = ago(rankedAt, now);
  if (age < DELAYED_AFTER_MS) return { state: "fresh", text: `updated ${when}`, iso: rankedAt };
  if (age < STALE_AFTER_MS) return { state: "delayed", text: `last updated ${when}`, iso: rankedAt };
  return { state: "stale", text: `last updated ${when} — updates are delayed`, iso: rankedAt };
}

// One request per page view, shared by every LiveDot on the page.
let statusPromise: Promise<SiteStatus | null> | null = null;
export function loadStatus(): Promise<SiteStatus | null> {
  statusPromise ??= fetch("/status.json", { cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<SiteStatus>) : null))
    .catch(() => null);
  return statusPromise;
}

/**
 * "updated X min ago" for the site's data. The timestamp comes from /status.json at view time,
 * never from the prerendered page, so pages stay byte-identical between hourly builds and a site
 * whose updates stopped can't claim to be fresh:
 *   < 2 h   gradient live dot + "updated X min ago"
 *   2–6 h   dimmed dot + "last updated X h ago"
 *   > 6 h   dimmed dot + "last updated X h ago — updates are delayed"
 *   no data no dot, "updated recently"
 */
export function LiveDot({ className }: { className?: string }) {
  const [status, setStatus] = useState<SiteStatus | null>(null);
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    loadStatus().then((s) => live && setStatus(s));
    const tick = () => setNow(Date.now());
    tick();
    const t = setInterval(tick, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  const f = now === null ? ({ state: "unknown" } as const) : freshness(status?.rankedAt, now);
  return (
    <span className={cn("inline-flex items-center gap-2 font-mono text-xs text-fg/50", className)}>
      {f.state === "fresh" && <span className="gr-live-dot" aria-hidden />}
      {(f.state === "delayed" || f.state === "stale") && <span className="inline-block size-2 rounded-full bg-fg/40" aria-hidden />}
      {f.state === "unknown" ? <span>updated recently</span> : <time dateTime={f.iso}>{f.text}</time>}
    </span>
  );
}
