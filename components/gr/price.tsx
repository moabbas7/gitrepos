"use client";

import { CURRENCIES, formatPrice, PRICES, type PackageId } from "@/lib/promote/currency";
import { useCurrency } from "@/lib/promote/use-currency";
import { cn } from "@/lib/utils";

/**
 * A package price in the visitor's currency. Every currency is rendered in the same grid cell and
 * only the active one is visible, so the cell is always as wide as the widest price: switching
 * currency after load never shifts the layout. The prerendered HTML shows USD.
 */
export function Price({ pkg, field = "price", className }: { pkg: PackageId; field?: "price" | "was"; className?: string }) {
  const cur = useCurrency();
  return (
    <span className={cn("inline-grid", className)}>
      {CURRENCIES.map((c) => {
        const v = PRICES[pkg][c][field];
        const on = c === cur;
        return (
          <span key={c} className={cn("[grid-area:1/1]", !on && "invisible")} aria-hidden={on ? undefined : true}>
            {v !== null && field === "was" && <span className="sr-only">was </span>}
            {v !== null ? formatPrice(v, c) : null}
          </span>
        );
      })}
    </span>
  );
}
