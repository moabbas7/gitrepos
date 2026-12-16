import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { InstagramIcon } from "@/components/gr/brand-icons";
import { Button } from "@/components/gr/button";
import { Container } from "@/components/gr/container";
import { PageHero } from "@/components/gr/page-hero";
import { Prose } from "@/components/gr/prose";
import { INSTAGRAM_DM_URL } from "@/lib/promote/booking";
import { INSTAGRAM_HANDLE } from "@/lib/site";
import { STATIC_COPY } from "@/lib/site-data/copy";
import { pageMetadata, pageOgPath } from "@/lib/site-data/seo";

export const dynamic = "force-static";

const copy = STATIC_COPY.contact;
export const metadata: Metadata = pageMetadata({ title: copy.title, description: copy.description, path: "/contact", og: pageOgPath(copy.ogKey) });

export default function Page() {
  return (
    <>
      <PageHero
        eyebrow={copy.eyebrow}
        title={copy.headline}
        lead={copy.lead}
        crumbs={[
          { name: "Home", path: "/" },
          { name: "Contact", path: "/contact" },
        ]}
      >
        <Button asChild>
          <a href={INSTAGRAM_DM_URL} target="_blank" rel="noopener">
            <InstagramIcon className="size-4" />
            Message @{INSTAGRAM_HANDLE}
            <ArrowUpRight aria-hidden />
          </a>
        </Button>
      </PageHero>
      <Container>
        <Prose>
          <p>
            The only way to reach us is a direct message to <strong>@{INSTAGRAM_HANDLE}</strong> on Instagram. Questions, corrections, or a request to
            remove a repository are all welcome. We usually reply within 24 hours.
          </p>
          <p>
            Want to promote your own project? See <Link href="/promote">Promote</Link> for how sponsorships work, then DM us to book.
          </p>
        </Prose>
      </Container>
    </>
  );
}
