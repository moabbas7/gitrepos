import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { InstagramIcon } from "@/components/gr/brand-icons";
import { Button } from "@/components/gr/button";
import { Container } from "@/components/gr/container";
import { Aurora, GradientText } from "@/components/gr/hero-fx";
import { INSTAGRAM_DM_URL } from "@/lib/promote/booking";
import { INSTAGRAM_HANDLE } from "@/lib/site";

export const dynamic = "force-static";

export const metadata: Metadata = { title: "Thanks for your payment", robots: { index: false, follow: true } };

/** Where Dodo Payments checkout sends buyers after paying. Never reads the query string (payment id, email). */
export default function Page() {
  return (
    <section className="relative isolate flex-1 overflow-hidden">
      <Aurora className="-inset-x-[30vw] -top-24 bottom-0 opacity-60" />
      <Container className="max-w-[720px] space-y-6 py-20 sm:py-28">
        <p className="gr-eyebrow">Payment · received</p>
        <h1 className="text-[40px] leading-[1.04] tracking-[-0.045em] sm:text-[56px]">
          Thanks, you&apos;re <GradientText>booked</GradientText>.
        </h1>
        <p className="text-[17px] leading-relaxed text-fg/64">
          One last step: DM <span className="text-fg">@{INSTAGRAM_HANDLE}</span> on Instagram with your repo link (or the link for your sponsor spot) so we
          can schedule it. We usually reply within 24 hours.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <a href={INSTAGRAM_DM_URL} target="_blank" rel="noopener">
              <InstagramIcon className="size-4" />
              Message @{INSTAGRAM_HANDLE}
              <ArrowUpRight aria-hidden />
            </a>
          </Button>
          <Button variant="secondary" asChild>
            <Link href="/">Back to GitRepos</Link>
          </Button>
        </div>
      </Container>
    </section>
  );
}
