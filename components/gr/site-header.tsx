import { Menu } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { INSTAGRAM_HANDLE, INSTAGRAM_URL } from "@/lib/site";
import { InstagramIcon } from "./brand-icons";
import { cn } from "@/lib/utils";
import { Container } from "./container";
import { SearchButton } from "./search-button";

type NavItem = { href: string; label: string; cta?: true };

export const NAV: readonly NavItem[] = [
  { href: "/", label: "Trending" },
  { href: "/rising", label: "Rising" },
  { href: "/new", label: "New" },
  { href: "/languages", label: "Languages" },
  { href: "/topics", label: "Topics" },
  { href: "/digests", label: "Digests" },
  { href: "/promote", label: "Promote", cta: true },
];

/** The CTA pill: veiled brand gradient (white text stays AA), 1px light inner edge, gradient glow on hover/focus. */
const CTA =
  "rounded-full font-medium text-fg shadow-[inset_0_0_0_1px_rgb(250_250_250/0.16)] [background:var(--gr-grad-veiled)] transition-shadow hover:shadow-[inset_0_0_0_1px_rgb(250_250_250/0.24),0_0_18px_-2px_rgb(97_43_251/0.6)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-g1";

/** Sticky glass header: logo, nav, search (⌘K / tap), Instagram. Mobile nav is a no-JS <details>. The skip link lives in the root layout, before the sponsor banner. */
export function SiteHeader() {
  return (
    <header className="gr-header-glass sticky top-0 z-40">
      <Container className="flex h-16 items-center gap-3">
        <Link href="/" className="mr-2 inline-flex shrink-0 items-center gap-2.5 rounded-lg" aria-label="GitRepos home">
          <Image src="/logo.png" alt="" width={28} height={28} priority className="rounded-md" />
          <span className="font-heading text-[17px] font-semibold tracking-[-0.02em]">GitRepos</span>
        </Link>
        <nav aria-label="Main" className="hidden lg:block">
          <ul className="flex items-center gap-1">
            {NAV.map((n) => (
              <li key={n.href}>
                <Link
                  href={n.href}
                  className={cn(
                    "inline-flex h-10 items-center rounded-full px-3 text-[14px]",
                    n.cta ? cn(CTA, "ml-1 px-4") : "text-fg/64 transition-colors hover:bg-fg/6 hover:text-fg",
                  )}
                >
                  {n.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <SearchButton />
          <a
            href={INSTAGRAM_URL}
            target="_blank"
            rel="noopener"
            aria-label={`@${INSTAGRAM_HANDLE} on Instagram`}
            className="inline-flex size-10 items-center justify-center rounded-full text-fg/64 transition-colors hover:bg-fg/6 hover:text-fg"
          >
            <InstagramIcon className="size-[18px]" />
          </a>
          <details className="group relative lg:hidden">
            <summary
              aria-label="Menu"
              className="inline-flex size-10 cursor-pointer list-none items-center justify-center rounded-full text-fg/64 transition-colors hover:bg-fg/6 hover:text-fg [&::-webkit-details-marker]:hidden"
            >
              <Menu aria-hidden className="size-5" />
            </summary>
            <nav aria-label="Main" className="gr-glass absolute right-0 mt-2 w-56 rounded-2xl bg-bg/95 p-2 backdrop-blur-xl">
              <ul>
                {NAV.map((n) => (
                  <li key={n.href}>
                    <Link
                      href={n.href}
                      className={cn(
                        "flex h-11 items-center px-3 text-[15px]",
                        n.cta ? cn(CTA, "mt-1 justify-center") : "rounded-xl text-fg/64 hover:bg-fg/6 hover:text-fg",
                      )}
                    >
                      {n.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          </details>
        </div>
      </Container>
    </header>
  );
}
