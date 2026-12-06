"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_CURRENCY, detectCurrency, type Currency } from "./currency";

// One detection per page view, shared by every price on the page.
let current: Currency = DEFAULT_CURRENCY;
let started = false;
const listeners = new Set<() => void>();

function start() {
  if (started) return;
  started = true;
  let storage: Storage | null = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  void detectCurrency({
    fetch: (u, i) => fetch(u, i),
    timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    storage,
  }).then((c) => {
    current = c;
    listeners.forEach((l) => l());
  });
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  start();
  return () => listeners.delete(cb);
}

/**
 * The visitor's currency. USD on the server and during hydration (so the prerendered HTML is the
 * same for everyone), then the detected one.
 */
export function useCurrency(): Currency {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => DEFAULT_CURRENCY,
  );
}
