"use client";

import { useEffect } from "react";

const INTERACTIONS = ["pointerdown", "keydown", "scroll", "touchstart"] as const;
/** After the page has loaded, wait this long (then for an idle moment) before loading ads. */
const AFTER_LOAD_MS = 3500;

/**
 * Loads the AdSense script once per visit, never during first render: on the visitor's first
 * interaction, or a few seconds after `load` when the main thread is idle, whichever comes first.
 * Keeps the page's own loading (LCP, TBT) free of ad JavaScript. The script also brings Google's
 * certified consent message (AdSense "Privacy & messaging") for the UK, EEA and Switzerland.
 * Rendered by the root layout only when ADS_ENABLED.
 */
export function AdsenseLoader({ client }: { client: string }) {
  useEffect(() => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      for (const e of INTERACTIONS) window.removeEventListener(e, load);
      window.removeEventListener("load", afterLoad);
      if (timer) clearTimeout(timer);
    };
    function load() {
      if (done) return;
      done = true;
      cleanup();
      if (document.querySelector("script[data-adsense]")) return;
      const s = document.createElement("script");
      s.async = true;
      s.crossOrigin = "anonymous";
      s.dataset.adsense = "";
      s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(client)}`;
      document.head.appendChild(s);
    }
    function afterLoad() {
      timer = setTimeout(() => {
        if ("requestIdleCallback" in window) window.requestIdleCallback(load, { timeout: 2000 });
        else load();
      }, AFTER_LOAD_MS);
    }
    for (const e of INTERACTIONS) window.addEventListener(e, load, { once: true, passive: true });
    if (document.readyState === "complete") afterLoad();
    else window.addEventListener("load", afterLoad, { once: true });
    return cleanup;
  }, [client]);
  return null;
}
