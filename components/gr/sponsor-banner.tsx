import { ArrowUpRight } from "lucide-react";
import Image from "next/image";
import type { Sponsor } from "@/lib/promote/config";
import { Badge } from "./badges";
import { BannerCheckoutLink } from "./banner-checkout-link";
import { Container } from "./container";
import { Price } from "./price";

/**
 * Slim sponsor bar above the header on every page (not sticky; only the header stays pinned).
 * Fixed 36px height and a single centred line that truncates, never wraps, so it can't shift the layout.
 * Shows the active banner sponsor from config/sponsors.json (slot "banner", picked by the
 * snapshot's day like the sidebar slot), otherwise an invitation that goes straight to the banner checkout in the visitor's currency.
 */
export function SponsorBanner({ sponsor }: { sponsor: Sponsor | null }) {
  return (
    <aside aria-label="Sponsor" className="border-b border-fg/8 bg-bg">
      <Container className="flex h-9 items-center justify-center gap-2.5 overflow-hidden text-[13px] whitespace-nowrap">
        <span className="gr-live-dot shrink-0" aria-hidden />
        <span className="shrink-0 font-mono text-[11px] font-medium tracking-[0.08em] text-fg/50 uppercase">Sponsor</span>
        <span aria-hidden className="h-3.5 w-px shrink-0 bg-fg/10" />
        {sponsor ? <Active sponsor={sponsor} /> : <Invite />}
      </Container>
    </aside>
  );
}

function Active({ sponsor }: { sponsor: Sponsor }) {
  return (
    <>
      <a
        href={sponsor.url}
        target="_blank"
        rel="sponsored nofollow noopener"
        className="group flex min-w-0 items-center gap-2 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-g1"
      >
        {sponsor.logo && <Image src={sponsor.logo} alt="" width={16} height={16} unoptimized className="size-4 shrink-0 rounded-[4px] object-contain" />}
        <span className="min-w-0 shrink-0 truncate font-medium text-fg underline decoration-transparent underline-offset-4 transition-colors group-hover:decoration-fg/50 max-sm:shrink">
          {sponsor.name}
        </span>
        <span className="hidden min-w-0 truncate text-fg/64 sm:block">{sponsor.text}</span>
        <ArrowUpRight aria-hidden className="size-3.5 shrink-0 text-fg/50 transition-colors group-hover:text-fg" />
      </a>
      <Badge kind="sponsored" className="h-5 shrink-0 text-[10px]" />
    </>
  );
}

function Invite() {
  return (
    <p className="min-w-0 truncate text-fg/64">
      <span className="hidden sm:inline">Your name on this line, seen on every page </span>
      <span aria-hidden className="hidden text-fg/50 sm:inline">
        ·{" "}
      </span>
      <BannerCheckoutLink className="text-fg underline decoration-fg/28 underline-offset-4 transition-colors hover:decoration-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-g1">
        Become the sponsor
      </BannerCheckoutLink>
      <span className="text-fg/50">
        {" "}
        · <Price pkg="banner" className="gr-num text-fg/64" />
        /mo
      </span>
    </p>
  );
}
