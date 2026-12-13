import type { Metadata } from "next";
import Link from "next/link";
import { Container } from "@/components/gr/container";
import { PageHero } from "@/components/gr/page-hero";
import { PrivacySettingsButton } from "@/components/gr/privacy-settings-button";
import { Prose } from "@/components/gr/prose";
import { ADS_ENABLED, INSTAGRAM_HANDLE, INSTAGRAM_URL } from "@/lib/site";
import { STATIC_COPY } from "@/lib/site-data/copy";
import { pageMetadata, pageOgPath } from "@/lib/site-data/seo";

export const dynamic = "force-static";

const copy = STATIC_COPY.privacy;
export const metadata: Metadata = pageMetadata({ title: copy.title, description: copy.description, path: "/privacy", og: pageOgPath(copy.ogKey) });
const UPDATED = "2026-12-13";

export default function Page() {
  return (
    <>
      <PageHero
        eyebrow={copy.eyebrow}
        title={copy.headline}
        lead={`Last updated ${UPDATED}.`}
        crumbs={[
          { name: "Home", path: "/" },
          { name: "Privacy", path: "/privacy" },
        ]}
      />
      <Container>
        <Prose>
          <p>
            This policy explains what happens to your data when you use GitRepos. In short: we don&apos;t have accounts, we don&apos;t set cookies of our
            own, and we don&apos;t sell anything about you. We use Google AdSense to show ads, and Google may use cookies for that (see{" "}
            <a href="#advertising">Advertising</a>).
          </p>
          <h2>What we collect</h2>
          <ul>
            <li>
              <strong>Analytics.</strong> We use Cloudflare Web Analytics to count page views. It is cookieless, doesn&apos;t fingerprint you and
              doesn&apos;t track you across sites. It records things like the page, referrer, country and browser type in aggregate.
            </li>
            <li>
              <strong>Server logs.</strong> Our host, Cloudflare, processes your IP address and request details to deliver the site and protect it from
              abuse, and keeps short-lived logs.
            </li>
            <li>
              <strong>Prices.</strong> To show prices in pounds, euros or dollars, your browser asks Cloudflare which country you&apos;re browsing from
              (falling back to your time zone) and remembers the currency in session storage until you close the tab. Only the currency is kept, on
              your device; nothing is sent to us.
            </li>
          </ul>
          <h2>Cookies</h2>
          <p>
            GitRepos itself sets no cookies. The only cookies or similar technologies (such as local storage) on the site come from Google AdSense,
            described below, and in the UK, the EEA and Switzerland they are only used for personalised ads with your consent.
          </p>
          <h2 id="advertising">Advertising</h2>
          <p>
            We use <strong>Google AdSense</strong> to show ads, which helps keep GitRepos free. Ads appear in clearly labelled
            &quot;Advertisement&quot; spaces in lists and on repository pages. Google and its partners choose the ads, not us.
          </p>
          <ul>
            <li>
              <strong>Cookies.</strong> Google and its advertising partners may use cookies, local storage and similar technologies to serve ads,
              limit how often you see them, measure their performance and prevent fraud. Third-party vendors, including Google, may use them to
              show ads based on your previous visits to this and other websites.
            </li>
            <li>
              <strong>Personalised and non-personalised ads.</strong> Personalised ads are based on your interests, inferred from your activity
              across websites. Non-personalised (limited) ads are based only on general context, such as the page you&apos;re reading and your rough
              location, and don&apos;t use a profile of you. Google may still use cookies or local storage for non-personalised ads, for example
              to cap how often an ad is shown and to detect fraud.
            </li>
            <li>
              <strong>Consent (UK, EEA and Switzerland).</strong> If you visit from the UK, the European Economic Area or Switzerland, Google shows
              its own consent message (a Google-certified consent management platform, part of the IAB Transparency &amp; Consent Framework)
              before any advertising cookies are used for personalised ads. You can consent, refuse, or choose purposes and vendors. If you refuse,
              you may still see non-personalised ads.
            </li>
            <li>
              <strong>Changing your choice.</strong>{" "}
              {ADS_ENABLED
                ? "You can change or withdraw your consent at any time with the button below, or with the “Privacy and cookie settings” link Google shows on the page."
                : "When ads are shown, you can change or withdraw your consent at any time from a “Privacy and cookie settings” button on this page or the link Google shows on the page."}{" "}
              Elsewhere, you can turn off personalised ads in <a href="https://adssettings.google.com">Google&apos;s Ad Settings</a> or visit{" "}
              <a href="https://www.aboutads.info/choices">aboutads.info</a> to opt out of some third-party vendors.
            </li>
          </ul>
          {ADS_ENABLED && (
            <div>
              <PrivacySettingsButton />
            </div>
          )}
          <p>
            Learn more in{" "}
            <a href="https://policies.google.com/technologies/partner-sites">How Google uses information from sites or apps that use its services</a>,{" "}
            <a href="https://policies.google.com/technologies/ads">how Google uses cookies in advertising</a>,{" "}
            <a href="https://policies.google.com/privacy">Google&apos;s Privacy Policy</a> and the{" "}
            <a href="https://support.google.com/adsense/answer/48182">Google AdSense Program Policies</a>.
          </p>
          <h2>GitHub data</h2>
          <p>
            Repository pages show public information from GitHub: repository names, owners, descriptions, topics, avatars and star counts. If you
            own a repository and want its page removed, DM <a href={INSTAGRAM_URL}>@{INSTAGRAM_HANDLE}</a> on Instagram and we&apos;ll remove it.
          </p>
          <h2>Promotion bookings</h2>
          <p>
            When you check a link on <Link href="/promote">Promote</Link>, your browser asks GitHub&apos;s public API about that repository
            directly. Nothing you type there is sent to us. Bookings happen in Instagram DMs, so we see what you send us there (your Instagram
            account and message) and use it only to arrange and deliver your promotion.
          </p>
          <h2>Third parties</h2>
          <ul>
            <li>Cloudflare (hosting, analytics).</li>
            <li>Google (AdSense advertising and its consent message; see Advertising above).</li>
            <li>GitHub (avatars are loaded from GitHub&apos;s servers; links lead to GitHub; the Promote check calls GitHub&apos;s API from your browser).</li>
            <li>Instagram, if you follow the link to @{INSTAGRAM_HANDLE} or book a promotion by DM.</li>
          </ul>
          <h2>Your rights</h2>
          <p>
            Depending on where you live (for example under the GDPR), you can ask for access to, correction of or deletion of personal data. Since we
            hold almost none, most requests are simple. DM <a href={INSTAGRAM_URL}>@{INSTAGRAM_HANDLE}</a> on Instagram.
          </p>
          <h2>Changes</h2>
          <p>We&apos;ll update the date at the top when this policy changes.</p>
        </Prose>
      </Container>
    </>
  );
}
