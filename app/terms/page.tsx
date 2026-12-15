import type { Metadata } from "next";
import Link from "next/link";
import { Container } from "@/components/gr/container";
import { PageHero } from "@/components/gr/page-hero";
import { Prose } from "@/components/gr/prose";
import { INSTAGRAM_HANDLE, INSTAGRAM_URL } from "@/lib/site";
import { STATIC_COPY } from "@/lib/site-data/copy";
import { pageMetadata, pageOgPath } from "@/lib/site-data/seo";

export const dynamic = "force-static";

const copy = STATIC_COPY.terms;
export const metadata: Metadata = pageMetadata({ title: copy.title, description: copy.description, path: "/terms", og: pageOgPath(copy.ogKey) });
const UPDATED = "2026-12-15";

export default function Page() {
  return (
    <>
      <PageHero
        eyebrow={copy.eyebrow}
        title={copy.headline}
        lead={`Last updated ${UPDATED}.`}
        crumbs={[
          { name: "Home", path: "/" },
          { name: "Terms", path: "/terms" },
        ]}
      />
      <Container>
        <Prose>
          <p>
            These terms apply to GitRepos and its Instagram account <a href={INSTAGRAM_URL}>@{INSTAGRAM_HANDLE}</a>. By using the site or booking
            a promotion you agree to them.
          </p>
          <h2>The service</h2>
          <p>
            GitRepos ranks public GitHub repositories by star growth. Rankings, counts and summaries are provided as-is, for information only, and may
            be delayed, incomplete or wrong. We don&apos;t endorse any repository, and you use third-party code at your own risk. Always check the source
            on GitHub.
          </p>
          <h2>Content and trademarks</h2>
          <ul>
            <li>
              Repository content (code, READMEs, logos, avatars) belongs to its owners. We link to it and show only names, short descriptions, topics
              and counts.
            </li>
            <li>The GitRepos name, logo and site design are ours.</li>
            <li>GitHub is a trademark of GitHub, Inc. GitRepos is not affiliated with GitHub.</li>
          </ul>
          <h2>Our data</h2>
          <p>
            The rankings and counts we compute are dedicated to the public domain under <Link href="/data">CC0 1.0</Link>. This doesn&apos;t cover
            GitHub content or the site&apos;s design.
          </p>
          <h2>README badge</h2>
          <p>You may embed the GitRepos badge in any README. We may change its look or retire it at any time.</p>
          <h2>Acceptable use</h2>
          <p>
            Don&apos;t try to disrupt the site, scrape it in a way that degrades it (use the <Link href="/data">data exports</Link> instead), or
            misrepresent our rankings.
          </p>
          <h2 id="promotions">Promotions</h2>
          <p>
            You can book an Instagram Story, an Instagram Reel, the website sidebar sponsor slot or the top banner on <Link href="/promote">Promote</Link>. These rules
            apply:
          </p>
          <ul>
            <li>
              <strong>Approval.</strong> Every booking is reviewed by hand. We may accept or decline any repository or link at our discretion, without
              giving a reason.
            </li>
            <li>
              <strong>Content rules.</strong> We don&apos;t promote malware or code that harms users, cracks or piracy, cheats or hacks, scams,
              phishing or token sales, adult content, or hateful or harassing content. We may remove a promotion, including a live one, that breaks
              these rules.
            </li>
            <li>
              <strong>Payment.</strong> We confirm your slot by DM first; you only pay once we&apos;ve approved your repo.
            </li>
            <li>
              <strong>Refunds.</strong> Declined bookings are fully refunded, and so is any promotion we can&apos;t post after you&apos;ve paid. Once a promotion is live
              it isn&apos;t refundable.
            </li>
            <li>
              <strong>No guarantees.</strong> We don&apos;t guarantee views, reach, clicks, stars or any other result. Any numbers we show are past
              averages.
            </li>
            <li>
              <strong>Our style.</strong> We make Stories and Reels in our own style and don&apos;t send drafts for approval. Paid posts are labelled as
              paid, and sponsor cards and the top banner as &ldquo;Sponsored&rdquo;.
            </li>
            <li>
              <strong>Rankings.</strong> Paying never changes a repository&apos;s position in our rankings.
            </li>
            <li>
              <strong>Sponsor slots.</strong> The website sponsor card runs for the agreed 7 days and the top banner for the agreed month. The
              banner sponsorship renews monthly until cancelled. Each appears from the first hourly site update on the start date (UTC) and is removed after the end date.
            </li>
            <li>
              <strong>Currency.</strong> Prices are shown in pounds in the UK, euros elsewhere in Europe and US dollars elsewhere. Payments are
              handled securely by Dodo Payments in USD, GBP or EUR at the price shown on the site.
            </li>
          </ul>
          <h2>Removal requests</h2>
          <p>
            Repository owners can ask us to remove their repository&apos;s page: DM <a href={INSTAGRAM_URL}>@{INSTAGRAM_HANDLE}</a> on Instagram.
          </p>
          <h2>Liability</h2>
          <p>
            To the extent the law allows, we&apos;re not liable for any loss arising from your use of the site. Nothing in these terms limits rights
            you have under applicable law that can&apos;t be limited.
          </p>
          <h2>Changes</h2>
          <p>We may update these terms and will change the date at the top when we do.</p>
        </Prose>
      </Container>
    </>
  );
}
