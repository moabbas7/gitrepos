"use client";

import type { ReactNode } from "react";
import { checkoutUrl } from "@/lib/promote/currency";
import { useCurrency } from "@/lib/promote/use-currency";

/**
 * The top banner's checkout link in the visitor's currency (USD, GBP or EUR, from the same
 * region detection as <Price>). The prerendered HTML links to the USD checkout.
 */
export function BannerCheckoutLink({ className, children }: { className?: string; children: ReactNode }) {
  const cur = useCurrency();
  return (
    <a href={checkoutUrl("banner", cur)} rel="noopener" className={className}>
      {children}
    </a>
  );
}
