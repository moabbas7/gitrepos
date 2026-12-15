import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { Container } from "@/components/gr/container";
import { CountUp } from "@/components/gr/count-up";
import { GradientText, WordReveal } from "@/components/gr/hero-fx";
import { PageHero } from "@/components/gr/page-hero";
import { PromoteBooking } from "@/components/gr/promote-booking";
import { Reveal } from "@/components/gr/reveal";
import { SectionHeading } from "@/components/gr/section-heading";
import { StatTile } from "@/components/gr/stat-tile";
import { PAYMENT_NOTE } from "@/lib/promote/booking";
import { hasResults, hasStats, PROMOTE_RESULTS, type ResultStats } from "@/lib/promote/config";
import { INSTAGRAM_HANDLE, INSTAGRAM_URL } from "@/lib/site";
import { STATIC_COPY } from "@/lib/site-data/copy";
import { pageMetadata, pageOgPath } from "@/lib/site-data/seo";

export const dynamic = "force-static";

const copy = STATIC_COPY.promote;
export const metadata: Metadata = pageMetadata({ title: copy.title, description: copy.description, path: "/promote", og: pageOgPath(copy.ogKey) });

const WHAT_YOU_GET = [
  {
    title: "Made for developers",
    body: `Our audience on @${INSTAGRAM_HANDLE} follows us for open-source projects. Your repo is shown to people who actually star, clone and share code.`,
  },
  {
    title: "We do the work",
    body: "We write and design the Story or Reel from your repo, README and demo. You don't need to send anything but the link.",
  },
  {
    title: "A link straight to your repo",
    body: "Stories carry a link sticker, Reels put the link in the caption, and the sidebar card and top banner link wherever you choose.",
  },
  {
    title: "Clearly labelled",
    body: "Paid posts, sponsor cards and the top banner are always marked as paid. Our trending rankings are never for sale.",
  },
];

const TIMELINE = [
  { step: "Check", body: "Pick a package and check your link here. It only takes a second." },
  { step: "Book", body: `DM @${INSTAGRAM_HANDLE} to book. We review your repo and reply, usually within 24 hours, with a date.` },
  { step: "Pay", body: "Once we've approved your repo, pay with the Pay button on this page, in USD, GBP or EUR." },
  { step: "Go live", body: "Your Story, Reel, sponsor card or banner goes live on the agreed date, and we send you the link." },
];

const RULES = ["Malware, or code that harms users or their devices", "Cracks, piracy or licence bypasses", "Cheats, hacks or bots for games and platforms", "Scams, phishing, fake giveaways or token sales", "Adult content", "Hateful or harassing content"];

const FAQ: { q: string; a: ReactNode }[] = [
  {
    q: "How do I pay?",
    a: (
      <>
        {PAYMENT_NOTE} Once we have, pay with the Pay button on this page, in USD, GBP or EUR.
      </>
    ),
  },
  { q: "How fast will it go live?", a: "We reply within about 24 hours and agree a date with you. Most promotions go live within a few days of approval." },
  { q: "What do you need from me?", a: "Just the link. For Stories and Reels it must be a public GitHub repository with a README. You can tell us what to highlight in the DM." },
  { q: "Can I promote a website or app that isn't on GitHub?", a: "Stories and Reels are for GitHub repositories only. The sidebar sponsor slot and the top banner accept any https link." },
  {
    q: "Which currency are the prices in?",
    a: "Prices show in pounds in the UK, in euros elsewhere in Europe, and in US dollars everywhere else, based on where you're browsing from. You pay in the currency shown.",
  },
  { q: "Can I approve the post before it goes live?", a: "We make it in our own style and don't send drafts, but tell us anything you want highlighted or avoided and we'll follow it." },
  { q: "How many views will I get?", a: "We can't promise numbers. Reach depends on the post and on Instagram. The results above are recent averages, not a guarantee." },
  {
    q: "What if you can't feature my repo?",
    a: "Then you don't pay. If we approved and you paid but we can't post it, you get a full refund.",
  },
  {
    q: "Does paying help my repo rank on GitRepos?",
    a: (
      <>
        No. Rankings come from real star counts only, as explained in our <Link href="/methodology">methodology</Link>.
      </>
    ),
  },
  {
    q: "Who runs this?",
    a: (
      <>
        GitRepos is the website of <a href={INSTAGRAM_URL}>@{INSTAGRAM_HANDLE}</a> on Instagram. Read more on the <Link href="/about">about page</Link>.
      </>
    ),
  },
];

const grouped = (n: number) => Math.round(n).toLocaleString("en-US");

function ResultRow({ label, s }: { label: string; s: ResultStats }) {
  if (!hasStats(s)) return null;
  return (
    <div className="space-y-3">
      <h3 className="text-[18px] tracking-[-0.015em]">{label}</h3>
      <dl className="grid gap-3 sm:grid-cols-3">
        {s.views !== null && (
          <StatTile label="Avg. views">
            <CountUp value={s.views} notation="compact" />
            <span className="sr-only"> ({grouped(s.views)})</span>
          </StatTile>
        )}
        {s.reach !== null && (
          <StatTile label="Avg. reach">
            <CountUp value={s.reach} notation="compact" />
            <span className="sr-only"> ({grouped(s.reach)})</span>
          </StatTile>
        )}
        {s.engagementRate !== null && <StatTile label="Avg. engagement">{s.engagementRate.toFixed(1)}%</StatTile>}
      </dl>
    </div>
  );
}

export default function Page() {
  const results = PROMOTE_RESULTS;
  return (
    <>
      <PageHero
        eyebrow={copy.eyebrow}
        title={<WordReveal parts={["Put your repo in front of ", <GradientText key="g">developers</GradientText>]} />}
        lead={
          <>
            A Story or Reel on <a href={INSTAGRAM_URL} className="text-fg underline decoration-fg/28 underline-offset-4 hover:decoration-fg">@{INSTAGRAM_HANDLE}</a>,
            or a sponsor spot on GitRepos: the sidebar, or the banner at the top of every page. Book by Instagram DM. {PAYMENT_NOTE}
          </>
        }
        crumbs={[
          { name: "Home", path: "/" },
          { name: "Promote", path: "/promote" },
        ]}
      />

      <Container className="space-y-24 sm:space-y-32">
        <section aria-labelledby="book" className="space-y-8">
          <SectionHeading eyebrow="Packages" title={<span id="book">Book a promotion</span>} lead="Launch prices. Pick one, paste your link, and we'll take it from there." />
          <PromoteBooking />
        </section>

        <section aria-labelledby="what" className="space-y-8">
          <SectionHeading eyebrow="What you get" title={<span id="what">Promotion that fits open source</span>} />
          <Reveal stagger className="grid gap-3 sm:grid-cols-2">
            {WHAT_YOU_GET.map((w) => (
              <div key={w.title} className="gr-glass rounded-2xl p-5">
                <h3 className="text-[18px] tracking-[-0.015em]">{w.title}</h3>
                <p className="mt-2 text-[15px] leading-relaxed text-fg/64">{w.body}</p>
              </div>
            ))}
          </Reveal>
        </section>

        <section aria-labelledby="timeline" className="space-y-8">
          <SectionHeading eyebrow="Timeline" title={<span id="timeline">From DM to live</span>} />
          <Reveal stagger as="ol" className="grid gap-3 md:grid-cols-4">
            {TIMELINE.map((t, i) => (
              <li key={t.step} className="gr-glass rounded-2xl p-5">
                <p className="gr-num text-[13px] text-fg/50">0{i + 1}</p>
                <h3 className="mt-2 text-[18px] tracking-[-0.015em]">{t.step}</h3>
                <p className="mt-2 text-[15px] leading-relaxed text-fg/64">{t.body}</p>
              </li>
            ))}
          </Reveal>
        </section>

        {hasResults(results) && (
          <section aria-labelledby="results" className="space-y-8">
            <SectionHeading
              eyebrow="Results"
              title={<span id="results">Recent averages</span>}
              lead={`Average numbers per post on @${INSTAGRAM_HANDLE}${results.updated ? `, ${results.updated}` : ""}. Every post is different, so these are not a guarantee.`}
            />
            <div className="space-y-8">
              <ResultRow label="Stories" s={results.story} />
              <ResultRow label="Reels" s={results.reel} />
            </div>
          </section>
        )}

        <section aria-labelledby="rules" className="space-y-8">
          <SectionHeading
            eyebrow="Content rules"
            title={<span id="rules">What we don&apos;t promote</span>}
            lead="We review every booking by hand and may decline any repo or link at our discretion. We never promote:"
          />
          <ul className="grid max-w-3xl gap-2 sm:grid-cols-2">
            {RULES.map((r) => (
              <li key={r} className="rounded-xl border border-fg/8 px-4 py-3 text-[15px] text-fg/64">
                {r}
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="faq" className="space-y-8">
          <SectionHeading eyebrow="FAQ" title={<span id="faq">Questions</span>} />
          <div className="max-w-3xl divide-y divide-fg/8 border-y border-fg/8">
            {FAQ.map((f) => (
              <details key={f.q} className="group">
                <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-3 text-[16px] font-medium text-fg [&::-webkit-details-marker]:hidden">
                  {f.q}
                  <span aria-hidden className="font-mono text-fg/50 transition-transform group-open:rotate-45 motion-reduce:transition-none">
                    +
                  </span>
                </summary>
                <div className="pb-5 text-[15px] leading-relaxed text-fg/64 [&_a]:text-fg [&_a]:underline [&_a]:decoration-fg/28 [&_a]:underline-offset-4">{f.a}</div>
              </details>
            ))}
          </div>
        </section>

        <section aria-labelledby="payment" className="gr-glass max-w-3xl rounded-2xl p-6">
          <h2 id="payment" className="gr-eyebrow">
            Payment
          </h2>
          <p className="mt-3 text-[17px] leading-relaxed text-fg">{PAYMENT_NOTE}</p>
          <p className="mt-2 text-[15px] leading-relaxed text-fg/64">
            If you pay before we approve and we decline, you get a full refund. Full details are in our <Link href="/terms#promotions" className="text-fg underline decoration-fg/28 underline-offset-4">terms</Link>.
          </p>
        </section>
      </Container>
    </>
  );
}
