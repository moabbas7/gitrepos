"use client";

import { useEffect, useRef } from "react";
import { AD_LABEL_HEIGHT, AD_SLOT_HEIGHTS, ADS_CONFIG, type AdSlotKind } from "@/lib/ads";
import { ADSENSE_CLIENT } from "@/lib/site";
import { cn } from "@/lib/utils";

export { AD_SLOT_HEIGHTS, type AdSlotKind };

declare global {
  interface Window {
    adsbygoogle?: unknown[];
  }
}

/** A position shows an ad only when ads are on and it has an ad unit ID in config/ads.json. */
export const adSlotActive = (kind: AdSlotKind, enabled: boolean) => enabled && !!ADSENSE_CLIENT && !!ADS_CONFIG.slots[kind];

/**
 * One AdSense display unit in a fixed-height frame (label + ad), so nothing shifts when the ad
 * loads or stays unfilled (CLS 0). No data-ad-format: AdSense fills the box we give it and can't
 * resize it. Renders nothing unless adSlotActive(). The 600px sidebar unit is desktop only.
 * The AdSense script itself is loaded once, late, by AdsenseLoader (root layout).
 */
export function AdSlot({ kind, enabled, className }: { kind: AdSlotKind; enabled: boolean; className?: string }) {
  if (!adSlotActive(kind, enabled)) return null;
  return (
    <div
      data-ad-position={kind}
      className={cn("w-full", kind === "sidebar" && "hidden lg:block", className)}
      style={{ height: AD_SLOT_HEIGHTS[kind] + AD_LABEL_HEIGHT }}
    >
      <p className="font-mono text-[11px] tracking-[0.08em] text-fg/50 uppercase" style={{ height: AD_LABEL_HEIGHT, lineHeight: `${AD_LABEL_HEIGHT - 4}px` }}>
        Advertisement
      </p>
      <AdUnit kind={kind} />
    </div>
  );
}

function AdUnit({ kind }: { kind: AdSlotKind }) {
  const ref = useRef<HTMLModElement>(null);
  useEffect(() => {
    const el = ref.current;
    // Only visible units (a hidden one has no width and AdSense would log an error); once each.
    if (!el || !el.offsetWidth || el.dataset.adsbygoogleStatus) return;
    try {
      (window.adsbygoogle = window.adsbygoogle || []).push({});
    } catch {
      // An ad never breaks the page.
    }
  }, []);
  return (
    <ins
      ref={ref}
      className="adsbygoogle"
      style={{ display: "block", width: "100%", height: AD_SLOT_HEIGHTS[kind] }}
      data-ad-client={ADSENSE_CLIENT}
      data-ad-slot={ADS_CONFIG.slots[kind]}
      data-full-width-responsive="false"
    />
  );
}
