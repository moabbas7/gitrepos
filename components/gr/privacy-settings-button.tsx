"use client";

import { Button } from "./button";

interface GoogleFc {
  callbackQueue?: unknown[];
  showRevocationMessage?: () => void;
}

declare global {
  interface Window {
    googlefc?: GoogleFc;
  }
}

/**
 * Reopens Google's consent message (AdSense "Privacy & messaging") so a visitor can change or
 * withdraw consent. Queued, so it works even before the AdSense script has loaded (the loader
 * starts on the click itself). Only rendered when ads are on.
 */
export function PrivacySettingsButton() {
  const open = () => {
    const fc = (window.googlefc = window.googlefc || {});
    fc.callbackQueue = fc.callbackQueue || [];
    fc.callbackQueue.push(() => window.googlefc?.showRevocationMessage?.());
  };
  return (
    <Button variant="secondary" onClick={open}>
      Privacy and cookie settings
    </Button>
  );
}
