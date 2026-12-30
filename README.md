# GitRepos

Trending GitHub repositories, updated every hour, at **<https://gitrepos.dpdns.org>**. It's the website for the [@gitrepos.si](https://instagram.com/gitrepos.si) Instagram account.

Everything runs on free tiers that don't need a credit card: **Cloudflare Workers + D1**, **GitHub Actions**, a **`data` branch** in this repo, and the **Gemini** free tier.

> Status: public site + SEO, plus a launch version of `/promote` (booking by Instagram DM, no checkout). Payments, the Instagram API and admin come later.

---

## How it works

```
               every hour (GitHub Actions, public repo = unlimited minutes)
┌──────────────┐   ┌───────────────────────────┐   ┌────────────────────┐   ┌─────────────────┐
│ GH Archive   │──▶│ ingest-gharchive          │──▶│ data branch         │   │ Cloudflare D1   │
│ (event sample)│   │ WatchEvent sample per hour │   │  raw/hourly (48h)   │   │  repos          │
└──────────────┘   └───────────────────────────┘   │  daily/ (35d)       │   │  repo_daily     │
┌──────────────┐   ┌───────────────────────────┐   │  meta/repos         │   │  rankings (JSON)│
│ GitHub API   │──▶│ rank / refresh-metadata    │──▶│  meta/stars history │──▶│  topics, digests│
│ GraphQL+Search│   │ real star counts, spam guard│  └────────────────────┘   │  job_runs, ...  │
└──────────────┘   └───────────────────────────┘                             └────────┬────────┘
                                                                                      │ build-snapshot
          opennextjs-cloudflare build ◀── public/ artifacts ◀── .data/site.json ◀──┘
                                  │        (emit-static)        (build-snapshot)
                                  │
                                  ▼
                 Cloudflare Workers static assets: prerendered pages (free, unlimited requests)
                 Worker "gitrepos-site" on https://gitrepos.dpdns.org
```

- **GH Archive is used for discovery.** In 2026 GH Archive only carries a small sample of public events. An hour of data is about 3–8 MB, down from about 65 MB in mid-2025. Its WatchEvent counts show *which* repos are getting attention, but they aren't true star totals.
- **Star gains are real.** Each time we fetch metadata, `stargazerCount` is recorded in `meta/stars.json.gz`:
  - **Top movers:** every hour.
  - **Tracked set (~5,000 repos):** every 6h.

  Today, Week and Month are `stars now − stars at (now − window)`, interpolated between samples.
- **GitHub Search fallback.** Search (`stars:>50 pushed:>=…` / `created:>=…`, split by language) finds new repos every 6h. It also takes over hourly whenever GH Archive falls more than 3h behind.
- **Hosting model.** Every public page is **prerendered at build time** and served from Workers static assets. The OpenNext cache is the read-only *static assets* cache, so there's no R2, KV or Durable Objects. Freshness comes from the hourly CI rebuild + deploy. A page view uses almost no Worker CPU, which keeps us inside the Free plan's 10 ms limit.
- **D1 holds only what the site needs:**
  - tracked repo metadata
  - daily totals (stars gained ≥ 3 that day, plus a star-count snapshot)
  - one JSON row per ranking list
  - topics and digests
  - orders, campaigns and clicks (from prompt 2)
- **Access model (replaces Supabase RLS).** D1 is reachable only through the Worker binding, and from Actions with a scoped API token.
  - Pages read a build-time snapshot through `lib/db/public.ts`, which is read-only and covers repos, rankings, topics and digests.
  - Everything else is in `lib/db/server-only.ts`.

### Jobs

| Job | Schedule (UTC) | What it does | D1 writes/day |
|---|---|---|---|
| `ingest-gharchive` | hourly :05 (Worker) | Stream the hour's file and count WatchEvents per repo into `raw/hourly/`. Catches up to 48h back | 0 |
| `rank` | hourly, after ingest | Fresh stars for ~1,200 movers (GraphQL, 100/query), then Today/Week/Month × Trending/Rising/New, HOT = top 1%, spam guard. One row per list | ~6k |
| build + deploy | hourly, after rank | `build-snapshot` → `build:static` → OpenNext build → asset check → deploy → check the domain serves this build → deploy the redirect Worker | a few (`first_published_at`) |
| `refresh-metadata` | 00:40, 06:40, 12:40, 18:40 (Worker) | Search discovery, GraphQL for the tracked set, spam guard (top 300), READMEs. Unchanged rows are skipped | ≤20k |
| `snapshot` | daily 01:20 (Worker) | Daily file from star history, `repo_daily` rows, `ranking_history` | ~6k |
| `rollup-and-prune` | daily, after snapshot | Delete hourly files >48h and daily files >35d. Prune `repo_daily` >400d, stale repos and old `job_runs`. Recompute topics | ~1–6k |
| `summaries` | daily, after prune | Gemini summaries for the top 40 repos and template summaries for the rest. Never fails | ≤1k |
| `social` | 3 h and 1.5 h before each carousel post (Worker, UK time) | Generate the next Instagram carousel, schedule it in Buffer, re-check queued posts (see "Instagram carousels") | ~10 |
| `extras` | hourly 08:00–20:00 UK, and 30 min after a live launch post or Story (Worker) | Prepare the 12:00 promo Story, check for big AI launches, read live posts back from Buffer (see "Launch posts and promo Story") | ~10 |
| `learn` | daily 02:00 UK (Worker) | Read post metrics from Buffer, score the posts, adjust the daily theme and hook weights, write the `insights` and `brief` sheets (see "Auto-learn loop"); before that, read the competitors (see "Competitors") | ~360 |
| `longform` | Saturday 10:00 UK, retries until Sunday 14:00, follow-up on Sunday (Worker) | Render the weekly YouTube video, upload it as the mode allows, post its teaser (see "Long-form YouTube") | ~20 on those days |
| `channels` | by hand only | Draft test for TikTok and YouTube (see "TikTok and YouTube") | ~2 |
| `digests` | daily, after summaries | Weekly digest for the last full ISO week, monthly for the last full month, if missing and fully covered by tracking. Gemini intro, template fallback | ≤2 |

**Reliable schedule.** GitHub's own cron skipped most "hourly" runs (6 runs in ~30 h). The small `gitrepos-cron` Worker (`cron/`) runs a Cron Trigger every 10 minutes on Workers Free and starts the workflows with `workflow_dispatch`:
- **Slots:** hourly from :05, metadata at 00:40 / 06:40 / 12:40 / 18:40, daily at 01:20 (UTC). `social` 3 h and 1.5 h before each carousel post (UK local time, follows GMT/BST). A slot stays due until a run of that workflow exists for it, so a missed tick catches up on the next one. Cancelled and deploy-only runs don't count.
- **No double runs:** a workflow that's already queued or running is skipped, and nothing is dispatched while another run is waiting in the shared `data-branch` queue (GitHub keeps only one waiting run per group, so a new one would cancel it). At most one dispatch per tick, daily → metadata → hourly → social. `social` has its own `social` concurrency group, so it never waits in or disturbs the `data-branch` queue. `reels`, `extras` and `learn` have their own groups too and are dispatched alongside.
- **GitHub cron stays as a backup** (hourly :47, metadata :55, daily 01:50). Each workflow's first job, `gate` (`cron/src/gate.ts`), ends a `schedule` run straight away when the Worker already covered the slot. The `data-branch` concurrency group sits on the main job, so the gate never waits in the queue.
- **Honest "updated X ago":** each tick reads `https://gitrepos.dpdns.org/status.json` (`SITE_URL` in `cron/wrangler.jsonc`). If the data is more than 2.5 h old, the Worker logs `stale` and re-dispatches hourly (at most every 50 min) even mid-slot. The site itself computes the age in the browser (see "Requests and size").
- **Logs:** every decision goes to Workers Logs. Dispatches, errors, blocked skips and stale alerts also go to the D1 `dispatch_log` table (kept 14 days). `https://gitrepos-cron.gitrepos.workers.dev/health` starts with `ok` and `alerts`: a carousel or reel not confirmed sent by Buffer an hour after its slot (failed, missed, skipped for lack of safe repos, never generated), the same for TikTok and YouTube once they are live, a change in Buffer's API schema (checked hourly, no key needed), or a bad dispatch token. Each new alert also gets one `dispatch_log` `error` row starting `ALERT`. Below that: the token status, the last dispatch, the site's data age, the last carousel slots with their Instagram links, reels status and the last 20 log rows.
- **Deploys:** CI deploys the Worker on every push to `main` (`deploy-cron` in `ci.yml`). Locally: `npm run cron:deploy`.

Every job writes a row to `job_runs` with start, end, status, rows read and written, DB size and any error.
- **Pre-flight.** Each workflow starts with `scripts/preflight.ts`, which stops the run with one clear message (in the log and the run summary) if:
  - only some Cloudflare secrets are set, or a value is malformed or has stray spaces or quotes
  - `wrangler.jsonc` and `D1_DATABASE_ID` point at different databases
  - the API token is inactive or lacks D1 or Workers access
  - a migration isn't applied to the remote D1

  A bad GitHub token is only a warning. Run it locally with `npx tsx scripts/preflight.ts --deploy`.
- **D1 limits in tests.** Every database adapter enforces D1's limits (100 bound parameters, 100 KB of SQL per statement), including the `node:sqlite` adapter the tests use. A query D1 would reject now fails in `npm test` too. Use `inClauseChunks()` from `lib/db/limits.ts` for `IN (…)` lists.
- **Budget guard.** Before writing, a job adds up today's `rows_written`. Above `D1_DAILY_WRITE_BUDGET` (80k of the 100k free) it stops non-critical writes and logs `throttled`.
- **Failed runs.** A failed run never deletes existing data.

### Ranking rules (spec §4.3)

- **Today / Week / Month:** stars gained in the last 24h / 7d / 30d.
- **Rising:** stars gained ÷ stars at the start of the window, for repos that started with 50–5,000 stars.
- **New:** created in the last 30 days, sorted by stars gained.
- **HOT badge:** top 1% of 24h velocity, minimum +20.
- **NEW badge:** created this calendar year.
- **Excluded:**
  - archived, fork, empty or missing repos
  - spam and malware lures (score ≥ 6, below), and anything on the manual blocklist

### Spam guard and blocklist

GitHub no longer lists a repo's stargazers (the API returns nothing, even for big repos), so the original "young stargazers" check almost never has data. `jobs/lib/spam.ts` now scores signals GitHub still exposes, fetched with one small GraphQL query per 5 repos:

| Signal | Points |
|---|---|
| Owner account created < 1 day before the repo (< 30 days: +1) | +3 |
| Owner has ≤ 2 public repos | +1 |
| Releases whose assets are only executables or archives (`.exe .msi .scr .dll .bat .cmd .zip .rar .7z` …) | +2 |
| ≥ 5 such releases within 7 days | +1 |
| Lure keywords (crack, cheat, aimbot, injector, executor, keygen, mod menu, emulator, compatibility layer, free Robux …) **and** a spike (< 30 days old, > 300 stars/day) | +2 |
| < 200 KB of code, > 500 stars **and** a release to download | +2 |
| > 60% of the 30 newest fork owners (or stargazers, if GitHub returns them) are empty or brand-new accounts | +2 |

- **hide ≥ 6:** excluded everywhere. **review 4–5:** still shown, listed in the run summary. A brand-new account's first project scores at most 4.
- **When:** every hourly `rank` checks new entrants in the top 100 of the all-language lists (≤ 150 per run), so a lure can't sit at #1 until the next metadata refresh. `refresh-metadata` re-checks the top 300 movers. Verdicts are reused for 7 days.
- **Evidence:** `repos.spam_score` and `repos.spam_reasons` (JSON), plus a table in the Actions run summary.
- `trustno1-coder/VIctory-NVIDIA` (#1 on 2026-11-29: owner created 66 s before the repo, 10 exe-only releases in 4 days, "compatibility layer" with 2,000+ stars/day) scores 9. `tests/spam-score.test.ts` checks this against the real API response.

**Hide a repo (manual blocklist, `repo_blocklist`):**

- **Actions → hide-repo → Run workflow** (repo, action, reason), or `gh workflow run hide-repo.yml -f repo=owner/name -f reason="malware lure"`. It writes the blocklist, then starts a deploy-only `hourly` run (no ingest/rank), so the site changes in about 5–8 minutes.
- Locally: `npm run hide -- owner/name --reason "…"`, `npm run allow -- owner/name` (keeps a spam-guard, review-band or content-filter false positive on the site), `npm run unhide -- owner/name`, `npx tsx scripts/moderate.ts list`. These use the remote D1 when the Cloudflare env vars are set.
- A hidden repo leaves the lists, its page, search, sitemaps, badges, OG images, exports and digests at the next build (`build-snapshot` filters stored rankings too, so no re-rank is needed). Its URL shows the 404 page without a link to GitHub: `/hidden.json` holds truncated SHA-256 hashes of hidden names, not the names.
- One place decides what "hidden" means: `lib/site-data/hidden.ts` (`VISIBLE_REPO_SQL` for the jobs, `ON_SITE_REPO_SQL` and `siteFilter` for the site, `filterHidden`).

**Site-wide content filter (AdSense).** AdSense doesn't allow adult, gambling, piracy or malware content anywhere on a site, so the website applies the carousels' keyword filter too:

- **Words:** `contentFilter` in `config/social.json` (adult, gambling, uncensored AI, piracy, game cheats and Roblox executors, malware and lure terms). Whole-word or whole-phrase matching over the repo's owner, name, description, summary and topics, so "cheatsheet" never hits "cheat" (`lib/content-filter.ts`).
- **Lure templates:** `lurePattern()` in `lib/content-filter.ts` matches the descriptions of mass-produced download lures ("Free open-source Windows …", "… for Windows 10/11. …", "native 64-bit Windows 10/11 portable", "alternative access", the same keywords repeated). Checked against the live data of 2026-12-22.
- **Exceptions:** `contentFilterExceptions` (for example "cheat sheet", "anti cheat", "agent executor") are cut out before matching, for the carousels as well. For a one-off false positive, use `npm run allow -- owner/name`.
- **Review band:** repos with a spam score of 4–5 are kept off the site too. Unscored repos stay. The carousels already required a score below 4.
- **Effect:** a filtered repo is treated exactly like a hidden one. It's never built (pins don't override this), it leaves rankings, `/lists`, digests (even old ones), topics, search, sitemaps, badges, OG images, `/data` exports and `/latest`, and its URL 404s without a GitHub link (its hash is in `/hidden.json`). Topic slugs that match (`/topic/cheat`) get no page. `build-snapshot` logs the count as `contentFiltered`.
- **Limitation:** the badge fallback route has no data, so a filtered repo's old README badge shows the generic "Featured" badge, the same as for spam-hidden repos.
- Tests: `tests/site-filter.test.ts` runs D1 rows through the snapshot to every emitted surface.

---

### Domain and redirects

- **One canonical host: `https://gitrepos.dpdns.org`.** The site Worker is **`gitrepos-site`**. It's attached as a Workers **Custom Domain** in `wrangler.jsonc` (`routes[].custom_domain`), so Cloudflare creates the DNS record and certificate itself. `workers_dev` is off, so there's no second copy of the site.
- **Old address and `www`:** the tiny Worker in `redirect/` is named **`gitrepos`**, the name that owns `gitrepos.gitrepos.workers.dev`. It's also the Custom Domain for `www.gitrepos.dpdns.org`. Every request, static files included, gets a `301` to the same path and query on the canonical host. Cloudflare Redirect Rules can't act on workers.dev, which is why this is a Worker.
- **Cutover without downtime:** each hourly deploy runs `scripts/verify-site.ts`. It waits up to 4 minutes for `https://gitrepos.dpdns.org/status.json` to show this build's `rankedAt`, and only then deploys the redirect Worker. If the domain isn't serving, the redirect isn't deployed and the old address keeps serving whatever it served before.
- **Site URL:** `SITE_URL` in `lib/site.ts` (default `https://gitrepos.dpdns.org`) drives canonicals, sitemaps, robots, JSON-LD, OG image URLs, badge snippets and `status.json`'s `site`. CI doesn't override it. `tests/domain.test.ts` keeps it, the redirect target, the wrangler routes and the cron Worker's `SITE_URL` in agreement.
- **Token:** besides Workers Scripts and D1, `CLOUDFLARE_API_TOKEN` needs **Zone → Workers Routes → Edit** on the zone `gitrepos.dpdns.org` (setup step 2.4). `preflight --deploy` checks that it can see the zone and its routes, and names the missing permission if not.

---

## Public site (prompt 2)

Every public page is prerendered from `.data/site.json` at build time. Pages never query D1, and every dynamic route uses `dynamicParams = false`.

| Route | What |
|---|---|
| `/` | Trending feed: Today / Week / Month × Trending / Rising / New, language filter, load more, live "updated" dot |
| `/rising`, `/new` | The Rising and New lists |
| `/languages`, `/language/[lang]` | Per-language lists (the 25 languages the pipeline ranks) |
| `/topics`, `/topic/[topic]` | Topics with ≥ 3 built repos, up to 300 |
| `/repo/[owner]/[name]` | Stats, star chart, summary, topics, similar repos, README badge, "View on GitHub" |
| `/digests`, `/weekly/[week]`, `/monthly/[month]` | Digest archive and pages |
| `/methodology`, `/about`, `/privacy`, `/terms`, `/data`, `/search` | Content, CC0 export, search results |

### Static artifacts (`npm run build:static`)

`scripts/emit-static.tsx` writes these into `public/` (gitignored) after `build-snapshot`. They are served as plain static assets, which use no Worker requests:

- `/lists/<type>-<period>-<lang>.json`: data for tabs, the language filter and load more
- `/search-index.json`: the ⌘K palette and `/search`, searched entirely in the browser
- `/sitemap.xml` (index) and `/sitemaps/*.xml` (pages, languages, topics, digests, repos; split at 10k URLs)
- `/data/latest.{json,csv}` and `/data/daily/<date>.{json,csv}` (30 days): the CC0 export
- `/badge/featured.svg`, plus `/badge/<owner>/<name>.svg` for ranked repos only
- `/og/repo/*.png` and `/og/page/*.png`: OG images rendered at build with `next/og`. They're cached in `.data/og-cache` by content hash (persisted with `actions/cache`), so each build only renders the ones that changed.

**OG images never block a deploy.**
- **Text:** OG text is reduced to characters in the bundled Latin fonts (`lib/og/text.ts`). Arabic, CJK and emoji used to make the renderer download fonts mid-build, and one of them crashed it.
- **Caps:** each run renders at most `OG_MAX_RENDERS` (400) new images within `OG_TIME_BUDGET_S` (180 s), with a 15 s timeout per image. The most important pages render first.
- **Fallbacks:** anything failed, timed out or deferred gets a copy of the shared image (`og/page/repo.png` or `og/page/default.png`, and as a last resort the committed `lib/og/fallback.png`). It's retried on the next run.
- **Warnings:** failures show up as a workflow warning, never as a failure.

**Badge fallback.** When a repo leaves the lists, its badge file disappears. The request then falls through to `app/badge/[owner]/[name]/route.ts`, which returns the generic badge (a constant string, cached for a day, no D1), so a README never shows a broken image.

### Stable pages and the page budget

`jobs/lib/pages.ts` (pure logic in `lib/site-data/select-pages.ts`) decides which repo pages get built, in priority order:

1. **pinned**: `page_pins` (paid promos in prompt 3, manual pins). Always built, even past the budget.
2. **ranked**: in any current list.
3. **published**: had a page before. The page stays up with a "No longer trending" note, ordered by recent stars.
4. **fill**: other tracked repos, by weekly gains.

- **Budget:** `(MAX_ASSET_FILES − 3,000 reserve − rank badges) ÷ 2 files per repo` (the prerendered page plus its OG image), capped at `MAX_PREBUILT_REPOS`.
- **Retired pages:** published repos below the line are retired. Their URL shows the designed 404 with a link to the repo on GitHub.
- **First publication:** `build-snapshot` sets `repos.first_published_at` once, the first time a repo's page is built. This runs as a `job_runs` row, budget-checked.
- **Prune:** `rollup-and-prune` never deletes a repo whose page is still built.
- **Prompt 3:** to force a paid repo in, insert into `page_pins`.

### Early days

`lib/site-data/readiness.ts` compares tracking time (from the first successful `rank` run) with what each period needs (Today 24h, Week 7d, Month 30d). Until a period is ready, lists show "Collecting star history" notes. Empty lists, topics, digests, `/data` and short star charts have designed empty states, and an empty snapshot still builds a complete site.

### Analytics, ads

- **Analytics:** Cloudflare Web Analytics is cookieless. It loads only when the `NEXT_PUBLIC_CF_BEACON_TOKEN` Actions variable is set. The token belongs to a Web Analytics site for `gitrepos.dpdns.org`, added with the manual JS snippet, not automatic injection (that would count views twice).
- **Ads:** Google AdSense, switched off until approval. See [AdSense](#adsense) below.

### AdSense

Three switches (`lib/ads.ts`):

| Switch | Where | Effect |
|---|---|---|
| `NEXT_PUBLIC_ADSENSE_CLIENT` | Actions variable, `ca-pub-` + 16 digits | Publishes `/ads.txt` (`google.com, pub-…, DIRECT, f08c47fec0942fa0`) and `<meta name="google-adsense-account">`. No script, no cookies. Enough to verify the site and request review. A malformed ID is ignored. |
| `ADSENSE_ENABLED` | Actions variable, `true`/`false` (default `false`) | With a valid ID: loads the AdSense script and turns on the configured ad slots. The script also brings Google's certified consent message (AdSense **Privacy & messaging**) for the UK, EEA and Switzerland. There is no custom banner. |
| `config/ads.json` | committed | The ad unit ID (`data-ad-slot`) for `feed`, `sidebar` and `inline`. A position without an ID stays collapsed. |

- **Loading:** `AdsenseLoader` (root layout) adds the script once, on the first interaction or about 3.5 s after `load` when the browser is idle, so ad JavaScript never competes with the page's own loading (LCP, TBT).
- **Positions (`AdSlot`):**
  - feed, after #4 then every 7th, never last (home, `/rising`, `/new`, `/language/*`), 250 px;
  - home sidebar, below the topic and language cards, never next to the sponsor card, 600 px, desktop only;
  - repo page, inline above "Similar repositories" (280 px) and in the sidebar below the README badge (600 px, desktop only).

  There are no ads in the header or nav, the sponsor banner, `/promote`, the legal pages or the 404 page.
- **No layout shift:** each slot is a fixed-height frame: a 20 px "Advertisement" label plus the ad, and an `<ins>` with a fixed CSS height and no `data-ad-format`, so AdSense can't resize it. An unfilled slot keeps its space.
- **Consent:** `/privacy` has an Advertising section and, when ads are on, a "Privacy and cookie settings" button (`googlefc.showRevocationMessage()`).

**Applying (one time):**

1. Sign up at <https://adsense.google.com> with the Google account that should be paid. Enter `https://gitrepos.dpdns.org` as the site (`dpdns.org` is on the Public Suffix List, so this hostname counts as a site of its own).
2. Copy the publisher ID (`ca-pub-…`, under Account → Settings → Account information). In GitHub → Settings → Secrets and variables → Actions → **Variables**, add `NEXT_PUBLIC_ADSENSE_CLIENT` = that ID. Leave `ADSENSE_ENABLED` unset or `false`.
3. Wait for the next hourly deploy (or run `hourly` by hand), then check that `https://gitrepos.dpdns.org/ads.txt` shows the line and the home page source has the `google-adsense-account` meta tag.
4. In AdSense → Sites → `gitrepos.dpdns.org`: choose the **Meta tag** verification method → Verify → **Request review**. Review usually takes a few days to a few weeks.
5. Set up **Privacy & messaging** now (see below), so consent is in place before any ad is served.
6. After approval: Ads → By ad unit → **Display ads**. Create three responsive units (feed, sidebar, inline), put their `data-ad-slot` numbers in `config/ads.json`, commit, and set `ADSENSE_ENABLED` = `true`. Turn **Auto ads off** for the site, because auto ads place themselves and could land near the nav or the sponsor card, or shift the layout.

**Privacy & messaging (AdSense → Privacy & messaging):**

- **European regulations** (GDPR; covers the EEA, the UK and Switzerland): Create message → site `gitrepos.dpdns.org` → privacy policy URL `https://gitrepos.dpdns.org/privacy` → user choices **Consent**, **Do not consent** and **Manage options** → languages (English at least) → Publish.
- **US state regulations** (optional, for US state privacy laws): Create message → same site → Publish.
- Keep Google's "Privacy and cookie settings" link on (it lets visitors reopen the message). `/privacy` also has its own button.
- Ad serving for visitors who don't consent: leave the default (non-personalised/limited ads).
- Check **Sites → ads.txt status** says "Authorized" after the first deploy with the ID.


### Requests and size

- **Worker requests:** pages are prerendered into the OpenNext cache and served by the Worker through cache interception. That's very little CPU, but **each page view counts toward Workers Free's 100k requests/day**. Lists, search, OG images, badges and data files are true static assets and don't count. Links in lists use `prefetch={false}`, so scrolling a list doesn't fire RSC prefetches.
- **Page size:** a repo page's cache entry is about 166 KB (HTML about 105 KB, about 15 KB gzipped, plus the RSC payload for client navigation).
- **Small, deterministic deploys.** Wrangler uploads static assets by content hash, so only changed files cost upload time. Hourly builds are kept byte-stable:
  - **Build id = the code commit** (`generateBuildId` in `next.config.ts`), not a random id. Data-only rebuilds keep the same cache paths and flight data.
  - **No build or rank times in pages.** "updated X ago" (`LiveDot`) reads `/status.json` in the browser, sitemap `lastmod` is a date (a repo's own last change), and past daily exports carry their day.
  - **Repo pages drop prefetch segments** (`scripts/slim-cache.ts`, part of `npm run cf:build`). Nothing prefetches repo pages (`prefetch={false}` everywhere), so `segmentData` (about a third of each entry, including `_full`, a copy of `rsc`) was never served. Clicks are answered from `rsc`, hard loads from `html`.
  - **Leaner props:** the star chart gets `[day, stars]` tuples, and cards don't carry unused fields.
  - **OG images** stay 1200×630 PNG (the size every social site shows as a large card) but are compressed as palette PNGs with `sharp` (about 42 KB instead of 101 KB). Their text is stable: coarse star counts ("520+", "8.1k") and topics instead of the hourly rank and weekly gain, so they only re-render when the image visibly changes.
  - **Measured** with `scripts/build-report.ts` (600 seeded repos; `scripts/perturb.ts` gives 5% of repos a few stars, like an hour of real change):

    | | Before | After |
    |---|---:|---:|
    | Total size | 243.3 MiB | 145.5 MiB |
    | Repo page / OG image | 271 KiB / 101 KiB | 166 KiB / 42 KiB |
    | Files per repo | 3 | 3 |
    | Changed files, rebuild with identical data | 795 (180 MiB) | 3 (0.5 MiB) |
    | Changed files after a 5% star change | 795 (180 MiB) | 332 (43.5 MiB) |

    At 5,000 repos that's roughly 1.1 GB per build (was about 2 GB), of which only the changed pages upload. With identical data only `status.json` and `data/latest.*` differ. A repo page also changes when one of its six "similar repositories" gains stars, which accounts for most of the 181 changed repo pages.
  - **Checks:** CI's `build-realistic` rebuilds from the same data and fails if anything but `status.json` changes. Each hourly deploy writes the size, files per repo and changed-file count to the job summary.

## Promote (launch version)

`/promote` sells an Instagram Story ($2.99), an Instagram Reel ($5), the website sidebar sponsor slot ($39 / 7 days) and the top banner sponsor ($200 / month: the slim bar above the header on every page). There is no backend: the page is prerendered like every other page.

- **Booking:** the visitor picks a package and pastes a link. The browser checks it (`lib/promote/booking.ts`): a GitHub repo must parse, must not be in `/hidden.json` (blocklist + spam, the same file the 404 page uses), and must exist, be public and not be empty according to GitHub's public API. If GitHub rate-limits the visitor, booking still works and the DM says the repo is unverified. The page then shows a short message with **Copy message** and **Book on Instagram** (`https://ig.me/m/gitrepos.si`). We confirm by DM, and the visitor pays only after approval.
- **`config/sponsors.json`** (you edit): `{ id, slot, name, url, text, logo?, start, end }`.
  - `slot` is `"banner"` or `"sidebar"`. `text` can be up to 80 characters for the banner and up to 90 for the sidebar. `id`s must be unique across both slots.
  - `start` and `end` are `YYYY-MM-DD`, inclusive, in UTC.
  - Each slot shows one sponsor at a time: the one whose dates include the build's day. If several overlap, the earliest start wins.
  - **Sidebar:** the sponsor's card appears at the top of the sidebar on the home page and every repo page. When there's none, a "Your project here" card links to `/promote#sponsor`.
  - **Banner:** the sponsor's name, text and optional logo appear in the bar above the header on every page. On mobile the text is hidden and only the name shows. When there's none, the bar says "Your name on this line, seen on every page · Become the sponsor · $200/mo" and links to `/promote#banner`.
  - Both are labelled "Sponsored" and use `rel="sponsored nofollow noopener"`. Put logo files in `public/sponsors/`, or use an https URL.
  - Example banner entry: `{ "id": "acme-dec", "slot": "banner", "name": "Acme", "url": "https://acme.dev", "text": "Deploy open-source apps in one command.", "logo": "/sponsors/acme.png", "start": "2027-01-01", "end": "2027-01-31" }`.
- **`config/prices.json`** (you edit): the price of each package (`story`, `reel`, `sponsor`, `banner`) in `USD`, `GBP` and `EUR`, as `{ price, was }`. `was` is an optional struck-through old price, or `null`.
  - Prerendered pages show USD. In the browser, each price switches to the visitor's currency: GBP in the UK and Crown dependencies, EUR in the rest of Europe, USD everywhere else.
  - The country comes from Cloudflare's `/cdn-cgi/trace` (`loc=`) on our own domain, falling back to the browser's time zone and then to USD. The result is cached in `sessionStorage` (`gr-currency`).
  - All three prices are rendered in the same space, so the swap causes no layout shift. The Instagram DM states the price in the currency shown.
  - A broken prices file fails `npm test` and the build, rather than showing a wrong price.
- **`config/promote-results.json`** (you edit): recent average views, reach and engagement rate for Stories and Reels. Numbers left `null` aren't shown, and the Results section stays hidden while all of them are `null`.
- All three files are read at build time, so a commit to `main` goes live with the next hourly build. `npm test` validates them.

## Instagram carousels

Branded 1080×1350 carousels for [@gitrepos.si](https://www.instagram.com/gitrepos.si/), generated from the live rankings and scheduled through Buffer. Copy rules: `brand/content-guide.md`. Slide design: DESIGN.md §10.

- **When** (`config/social.json`, UK local time):
  - Monday and Wednesday at 06:21 (`dailyDays`), one theme each (`config/themes.json`): cover + 5 repos + CTA (7 slides);
  - Friday 10:41: weekly recap, cover + 10 repos + CTA (12 slides).
- **Which repos.**
  - **Dailies:** the next theme in the rotation (15 themes, never the same one two days running). Repos fit by GitHub topic or by their own name/description, and must be gaining stars today and this week. A theme without 5 good repos is passed over for the next one. The "Trending today" theme uses the Trending Today list, topped up from Trending Week. Ethical hacking only picks from a hand-checked list and carries a disclaimer.
  - **Recap:** the top gainers from Saturday 00:00 UK to generation time, from star history.
  - **Always 5 or 10:** if fewer safe repos are left, the slot is skipped and logged. The safety rules are never relaxed.
  - **Never posted:**
    - spam-hidden or blocklisted repos
    - spam score 4–5, or no spam verdict from the last 7 days (unscored repos are scored live)
    - archived, fork or empty repos
    - anything matching the content filter (adult, gambling, piracy, cheats, malware lures; the site uses it too)
    - anything without a usable summary
  - **No repeats:** a repo isn't reposted within 14 days. The recap is exempt, and posts on the same UK day never share a repo.
- **Copy.**
  - **Gemini** writes the hook, the cover headline, the slide lines and the caption paragraphs, and picks the headline angle. "5 repos that can make you money" is only allowed when every repo is about earning.
  - **Checks:** everything is checked against the guide: the number comes first (theme hooks: any number must be 5), no "star" words, no emojis, no URLs, the CTA "Comment LINK for every link.", and exactly 5 approved hashtags.
  - **Fallback:** if any check fails, or Gemini is slow or down, the template copy is used. It is just as strict and uses only the safe angles.
- **How it runs** (`jobs/social.ts`, workflow `social.yml`):
  1. **About 3 h before** a post: select, write the copy, render, then validate the caption and slides. The PNGs go to the orphan **`social` branch** (one force-pushed commit, 14 days kept), served at `raw.githubusercontent.com/<repo>/social/posts/<post-id>/NN.png`. The post is stored in D1 `social_posts`.
  2. **Push:** before anything goes out, every repo is re-checked against the blocklist, spam guard and content filter, and each image URL must serve a PNG. The slides are uploaded to Buffer's media service (Buffer no longer takes image URLs) and the post is created as a scheduled post on each channel in `config/social.json`. Each post is read back: it must be scheduled for automatic publishing at the slot time with every slide attached. If one channel fails or isn't as asked, the posts already created are deleted, so nothing half-pushed or wrongly scheduled stays in Buffer.
  3. **About 1.5 h before:** a second run retries anything that failed and re-checks queued posts. A post whose repo was hidden in the meantime is deleted from Buffer.
  4. **30 min after** the post: a check run reads it back from Buffer. Sent → `published` (with its Instagram link); a Buffer error, or still not sent → `missed` with Buffer's reason. Live reels get the same check.
  5. **If something breaks,** the slot is skipped cleanly (`failed`, then `missed`) and nothing broken is posted. The run fails (red, so GitHub emails you) and `/health` lists it under `alerts`. Each phase logs a `job_runs` row (`social:generate`, `social:push`, `social:skip`, `social:draft`) with what it did, and a run summary.
- **Draft test:** **Actions → social → Run workflow**, mode **draft**. It uploads the newest stored post's slides, creates a Buffer draft on each channel, reads it back and deletes it (tick **keep_draft** to look at it in Buffer first). Nothing is scheduled or stored.
- **Skip a post:** **Actions → skip-post → Run workflow** with the post id, e.g. `daily-2026-12-14-0621` (UK time) or `weekly-2026-12-18`. It removes the post from every Buffer channel (TikTok too) and marks it `skipped`. A slot that isn't generated yet is pre-marked and never generated.
- **Preview locally:** `npm run social:sample` renders 2 dailies and a recap from the live data into `.data/social-samples/` (read-only: remote D1 via wrangler, star history from the `data` branch). Add `GEMINI_API_KEY` to `.env.local` for AI copy.

### Launch posts and promo Story

Workflow `extras.yml`, job `jobs/extras.ts`. Each has a `mode` you switch by hand:

| Post | Config | When | Modes |
|---|---|---|---|
| Promo Story | `config/story.json` | every day, 12:00 UK | `dry-run` → `live` |
| Launch post | `config/launches.json` | at most one a day, 09:00–21:30 UK, 1 h from every other post | `dry-run` → `live` |

- **dry-run** builds everything and shows the images, caption and what each source reported in the run summary (**Actions → extras**). It makes no Buffer calls and nothing appears on `/latest`.
- **live** schedules the post in Buffer for automatic publishing and reads it back. A post Buffer wouldn't publish automatically, on time, with the right type and every image is deleted and flagged on `/health`. Switching back to `dry-run` doesn't remove a post that is already in Buffer: delete that one in Buffer.
- **Never twice:** the row in D1 (`promo_stories`, `launch_posts`) is written before anything is sent. A failure before Buffer's create call is retried by the next hourly run. If the result of the create call is unclear, it is never repeated: the job looks for the post in Buffer, and `/health` shows `CHECK`.
- **Launch sources:** anthropic.com/news, Claude's changelog and articles, OpenAI news, TechCrunch (AI, Canva) and The Verge (AI). canva.com blocks automated requests, so Canva launches only come from the news sites.
- **`/health`** has a `launches` section (mode, last check with each source's result, last posts) and a `story` section. `alerts` lists live problems only.
- Images: orphan branch `social-extras`, 14 days kept. `skip-post` doesn't cover these; delete the post in Buffer instead.

### TikTok and YouTube

The same posts also go to TikTok [@gitrepos.si](https://www.tiktok.com/@gitrepos.si) and YouTube [@gitrepos_si](https://www.youtube.com/@gitrepos_si), at the same time as on Instagram. TikTok goes through Buffer. YouTube Shorts are uploaded straight to the channel with the YouTube Data API (`lib/channels/shorts.ts`, the same `YOUTUBE_*` keys as the weekly video), because Buffer's free plan stopped publishing to YouTube in Dec 2026. Settings: `config/channels.json`. Code: `lib/channels/`.

| Post | TikTok | YouTube | Sent by |
|---|---|---|---|
| Daily carousel, Friday recap | photo post | – | `social` (job run `social:channels`) |
| Launch post | photo post | – | `extras` (`extras:channels`) |
| Reel, 20:42 daily; 06:21 Tue/Thu/Sat/Sun | video | Short, private with publish time = the slot (at most 3 per UK day) | `reels` (`reels:channels`) |
| Promo Story, `post-now` | – | – | Instagram only |

- **`mode` per channel**, switched by hand: `draft` sends nothing from the scheduled runs, only the draft test uses the channel. `live` posts. Going back to `draft` doesn't remove a post that is already in Buffer; it is still followed up.
- **Finding the channel:** TikTok by service and exact handle, in the Buffer organisation that has the Instagram channel; anything but exactly one match fails the run, and once `id` is set in the config it must be that channel. YouTube: before each upload the keys must belong to `@gitrepos_si` (`youtube.handle`). `youtube.name` and `youtube.id` are only used to read stats from Buffer.
- **Independent of Instagram:** they run after the Instagram step, in their own job run and D1 table (`channel_posts`, one row per post and channel). A problem there turns the run red but never touches the Instagram post, nor the other channel. TikTok still gets a carousel if Instagram's push failed.
- **Text:** the "Comment LINK" line becomes `All links: gitrepos.dpdns.org/latest`, the rest stays. Without a "Comment LINK" line, or with one below the hashtags, it goes above the hashtags. YouTube also gets `#shorts`, and a title from the first caption line (whole words, at most 100 characters). TikTok's last slide says the same instead of "Comment LINK"; its slides are sent as JPG.
- **Never twice, and only automatic (TikTok):** same life cycle as launch posts. The row is written first, Buffer's create call is made once, and the post is read back. One that Buffer would only remind you about, or that has the wrong time or media, is deleted and flagged on `/health` (`NEEDS_REVIEW`).
- **Never twice (YouTube):** the row is written and marked `IN_FLIGHT` before the one resumable upload: the same `reel.mp4`, the YouTube caption as its description, category 28, not made for kids, private with `publishAt` = the slot, so YouTube makes it public on time. It is read back right away (privacy, publish time, processing) and again after the slot, then `PUBLISHED` with its video id and link in `channel_posts`, on `/health` and on `/latest`. An upload whose answer was lost (`CHECK`) is only looked for by its tag (`gitrepos-<folder>-short`) among the channel's uploads, never sent again. Our YouTube permissions can't delete a video: take one back in YouTube Studio.
- **Refusals aren't retried:** a refusal that won't change on retry (a Buffer refusal such as its plan error, a YouTube 4xx, keys of another channel, a video longer than a Short) is stored once as `ERROR` ("refused, not retried"). The Worker alerts once and stops dispatching for it, so there's one red run, not one every 10 minutes. Failures that may pass (timeouts, 5xx) are retried while the window is open.
- **YouTube cap:** at most 3 Shorts per UK day (`youtube.maxPerUkDay`), counted from `channel_posts`. A 4th is not uploaded (`SKIPPED`). The long-form video doesn't count.
- **YouTube catch-up:** **Actions → reels → Run workflow** with *YouTube catch-up* ticked uploads each of today's (UK) reels whose slot has passed and whose Short never went out, public at once. Only for reels Instagram scheduled, never twice for the same reel.
- **Launch posts:** their related repos are re-checked (blocklist, spam guard, content filter) right before the TikTok post is sent.
- **Taken back:** `skip-post`, or a repo that gets hidden before the slot, also removes a carousel from TikTok.
- **`/health`** has a `channels` section with the last posts per channel (status, reason, link), and `alerts` lists the ones that failed or weren't confirmed sent.
- **Draft test:** **Actions → channels → Run workflow**, then pick `tiktok-carousel`, `tiktok-reel` or `youtube-reel`. TikTok: it prints the channel's id, uploads the newest carousel or reel, creates one Buffer draft, reads it back and deletes it. `youtube-reel` checks the keys belong to `@gitrepos_si` and prints the Short it would upload (title, description, settings). It uploads nothing. Nothing is scheduled or stored.

### Auto-learn loop

Workflow `learn.yml`, job `jobs/learn.ts`, code `lib/learning/`. Daily at about 02:00 UK. It posts nothing.

1. **Collect:** metrics of every post we sent in the last 30 days (YouTube 90) from Buffer, stored per day in D1 (`learn_snapshots`, `learn_posts`). Networks report different things: saves only on Instagram, watch time only on TikTok and Instagram Reels, no follows on reels. What isn't reported is left out, never counted as 0.
2. **Score:** 100 = typical for that platform. Saves + shares 35%, views + watch time 25%, follows 20%, comments 20%, adjusted for the post's age and compared with the median of the 30 days before it. An Instagram + TikTok carousel counts once, with the average of both.
3. **Learn:** themes and hook styles, from the last 120 days. Nothing changes until 3 themes have 3 posts each. A weight moves at most 10% a day and 25% in 7 days, and stays between 0.25 and 3.
4. **Use:** only the daily carousel's theme order and hook style. About 70% of days try a proven theme first, the rest the least-tested ones. Every safety rule, the schedule and the required caption lines are checked exactly as before.
5. **Tell Instinct:** two sheets in `gitrepos-insta-log.xlsx`, one upload. `insights` has a row per live reel (last 7 days refreshed), `brief` a row per day (last 30). All other sheets are copied byte for byte and checked before the upload. If someone changes the file meanwhile it starts again, 3 times at most.

- **Switch:** `config/learning.json` → `"learning": "off"` goes back to the plain rotation and freezes the weights. Metrics, insights and the brief carry on.
- **`/health`** has a `learning` section: last run, coverage, top and bottom themes, weights changed and why, both sheets' status. Problems are also in `alerts`. It and the Actions log are public, so they never show the brief, captions or raw numbers.
- **Drive access:** share the log file with the service account as **Editor**; the folder stays Viewer. The posting jobs still sign in read-only.
- **Backups:** the last 7 versions of the workbook from before each write are in D1. By hand: `npx tsx jobs/learn.ts backups`, then `npx tsx jobs/learn.ts export-backup <id>` saves one to `.data/` (git-ignored; the repo is public, never commit it).
- **`/latest` visits (optional):** add the secret `CF_ANALYTICS_TOKEN`, a Cloudflare API token with only **Account → Account Analytics → Read**. Visits after each post are stored in the report, not scored.
- **Test by hand:** **Actions → learn → Run workflow**, `dry_run` ticked: reads everything, writes nothing. Unticked is a real run; more than one a day is fine.

### Competitors

Steps of `learn.yml` before the learning step, code `lib/competitors/`, job `jobs/competitors.ts`. Accounts and switch: `config/competitors.json`. They may fail or time out without touching the learning run.

1. **Read:** the latest 12 public posts per account, once a day, **always logged out**. `jobs/competitors/read.py` uses Instaloader; accounts it got nothing from are tried with Camoufox (a Firefox made to look like an ordinary visitor's). One try per page, 4–8 seconds between pages, and the first refusal ends the pass. Never add a login, session or cookie: a block is meant to cost a day, not an account.
2. **Isolation:** both readers run in containers that get no secrets. Images are pinned by digest and packages by hash (`jobs/competitors/requirements-*.txt`). `camoufox` stays at 0.5.9: later versions only install a renamed package.
3. **Numbers:** a reel's views (its plays on the public Reels tab) against the account's own median and its followers; carousels and photos have no public views, so likes + comments. Posts under a day old and kinds with under 5 posts aren't compared.
4. **Trending page:** gittrend.io's repos, if its `robots.txt` allows it.
5. **Explain:** Gemini says why and suggests hooks, topics and gaps. A line that repeats 6 words of a caption, has a link or handle, or uses a number or repo that isn't in the data is dropped. Without Gemini the numbers stay.
6. **Brief:** the text goes at the end of the day's `brief` row, or "Not read today."

- **Stored** in D1 for 90 days (`competitor_*`). Captions are only there: never in the logs, on `/health` or in an artifact (artifacts of a public repo are public).
- **`/health`** has a `competitors` section: last read, method, posts read, blocked or not. An account that couldn't be read is also in `alerts`.
- **Once a day** also holds for runs by hand: a second run the same day reads nothing again. A dry run does read, but stores nothing, so a real run afterwards reads once more.

### Long-form YouTube

Workflow `longform.yml`, job `jobs/longform.ts`, code `lib/longform/`, tables `longform_*`. One narrated 10–12 minute video a week, public on Sunday 17:00 UK. It shares no concurrency group, journal or table with the other jobs, so a failure stays here.

**Mode** (`config/longform.json`, changed by hand only):

| Mode | YouTube | Teaser and `/latest` |
|---|---|---|
| `dry-run` (default) | nothing; the full render is checked, then discarded with the runner | no |
| `private` | private video, no publish time | no |
| `sample` (Actions page only) | private video "Sample: …" of the cold open, intro and first chapter, about 90 seconds | no |
| `live` | private with a publish time, Sunday 17:00 UK | yes, once YouTube says it is public |

The Actions page offers `sample`, `dry-run` and `private` for tests; it can't make a run live. Each mode keeps its own history, so tests don't use up topics or repos.

**Sample:** to judge a change of the look, run `sample`. It shows this week's newest script again, so only the pictures differ; tick "again" for a new topic. The summary gives the render speed and the time a 12-minute video would take. Better on a weekday: any run in the weekend window can delay the weekly render by up to 2 hours.

1. **Topic:** free alternatives to paid apps, best open-source X, trending this week, then our carousel themes. Least recently used first, never last week's; no repo again within 60 days. Same content filter, spam guard and theme rules as the carousels, checked again right before the upload.
2. **Prices:** `config/longform-prices.json` lists official pricing pages. An amount counts only if the exact plan, dollars and "per month" stand together on the page, read in the last 7 days, and it is inside the tool's `usdMonth` range (after a real price change, edit the range). Enterprise, add-on, compliance and usage prices are refused. The monthly-billed price is preferred; one billed yearly is labelled "billed annually"; it is stored with quote, URL and date (`longform_prices`). A total needs 3 of them.
3. **Script:** Gemini, one call per chapter. Each line needs a word-for-word quote from the README, metadata or price. 1,500–1,800 words, or the run fails and is retried. `hookErrors` checks the hook: the claim first (from checked numbers only), no greeting or "in this video", each chapter opens with the problem it solves, one re-hook halfway. After the voice: claim at most 5.5 s, intro 10–20 s.
4. **Voice:** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0), voice `af_heart`, in a container without secrets. It only gives line times; word times for the captions are estimated and set to the pauses in the sound.
5. **Video:** [Remotion](https://remotion.dev) draws `lib/longform/motion/` in a headless browser, part by part; ffmpeg joins the parts with the levelled voice. The cat's mouth follows [Rhubarb Lip Sync](https://github.com/DanielSWolf/rhubarb-lip-sync) (MIT, pinned by checksum). Pictures are screenshots of the public GitHub pages (logged out). If the render would take over 45 minutes, the remaining tool parts are drawn at 15 frames a second and doubled; the summary says so.
6. **Upload:** the row in `longform_videos` is marked before the upload starts. If the answer is lost it is never sent again; the video is looked up by its own tag.
7. **Teaser:** Instagram and TikTok at 17:30, through Buffer. Later (19:00 at most) if another post is within 30 minutes; other posts are only read. Not posted if the video isn't public.

- **Captions:** our two YouTube permissions don't include them. Each run keeps `captions.srt` as an artifact; add it in YouTube Studio → Subtitles.
- **Stopping a scheduled video:** only in YouTube Studio. The permissions don't allow changing or deleting one.
- **Thumbnail:** needs a phone-verified channel (<https://www.youtube.com/verify>). Without it the video is still uploaded and `/health` says so.
- **Remotion licence:** free for individuals and companies of up to 3 people. Above that a paid licence is needed. No licence key is set.
- **Altered-content flag:** `false`. YouTube asks for it on realistic fakes of people, places or events. The description says the narration is an AI voice.
- **Artifacts of a public repo are public:** only the script, captions, description and report are kept, never video, sound or pictures.
- **`/health`** has a `longform` section. Alerts: no video by Sunday 14:00, unclear upload, forced private, not public, thumbnail, teaser. A dry run raises none.

**Setup (once):** in Google Cloud enable *YouTube Data API v3* and create an OAuth client of type **Desktop app**. Put its id and secret in `.env.local`, then run `npm run youtube:auth`. It opens Chrome, checks that the channel is ours, saves the refresh token to `.env.local` and copies the three values one at a time (`npm run youtube:auth -- --copy` only copies).

### Buffer setup (one time)

1. **Connect @gitrepos.si in Buffer.** It must be an Instagram **Business or Creator** account, so Buffer publishes automatically. Personal profiles only get reminders.
2. **Create the API key:** <https://publish.buffer.com> → **Settings → API** → **Create a new API key**, then copy it. Don't paste it anywhere else.
3. **Store it as a GitHub secret:** repo → **Settings → Secrets and variables → Actions → New repository secret**. Name it `BUFFER_API_KEY` and paste the key as the value.
4. **Find your channels:** **Actions → social → Run workflow** with mode **dry-run**. The run summary lists your Buffer channels (id, service, name) and checks Buffer's live API schema. Nothing is created.
5. **Pick the channels:** put the ids you want into `config/social.json` → `"channels": [{ "id": "…", "service": "instagram" }]`, then commit. With no channels, posts are generated and stored but not pushed.

Buffer's free plan allows 10 scheduled posts per channel. At most about 2 carousels wait in the queue at any time.

## Free-tier budget

| Resource | Free limit | Our usage (target) |
|---|---|---|
| D1 rows written | 100,000/day | 30–40k/day (guard at 80k) |
| D1 rows read | 5M/day | ~0.7M/day |
| D1 storage | 500 MB per DB | well under 100 MB (`repo_daily` capped at 400 days) |
| Workers requests | 100k/day | static assets are free and unlimited. Only `/go`, webhooks and similar run the Worker |
| Workers CPU | 10 ms/request | prerendered pages, no SSR at request time |
| Workers static assets | 20,000 files/version | ≤18,000 (`npm run cf:check` fails the build above that) |
| GitHub GraphQL | 5,000 pts/h (PAT), 1,000 pts/h (Actions token) | ~40 pts/h hourly, ~300 pts per 6h refresh |
| GitHub Search | 30 req/min | ~42 requests per discovery run, paced at 2.1 s |
| Gemini | free tier RPM/RPD (see AI Studio) | 40 requests/day, about one every 4.5 s |
| GitHub Actions | unlimited for public repos | ~10 min/hour |

DB size and daily write totals are logged in `job_runs`. The admin page in prompt 2 shows them as "Job health".

---

## Setup

### 1. Local development

```bash
npm ci
cp .env.example .env.local        # fill in later; everything works with seed data first
npm run db:migrate                # apply migrations to the local D1 (.wrangler/)
npm run db:seed                   # fictional repos, 90 days of history, rankings, digests
npm run build:snapshot            # .data/site.json from the local D1
npm run build:static              # lists, search index, sitemaps, badges, OG images -> public/
npm run dev                       # http://localhost:3000
npm run preview                   # same build running in workerd (the real Workers runtime) on :8787
```


### 2. Cloudflare (Workers Free plan, no card)

1. `npx wrangler login`
2. Create the database:

   ```bash
   npx wrangler d1 create gitrepos
   ```

   - Copy the printed `database_id` into `wrangler.jsonc`, replacing `00000000-…`. It's an identifier, not a credential, so it's safe to commit.
   - Also put it in `D1_DATABASE_ID` in `.env.local`.
3. Apply the schema remotely:

   ```bash
   npm run db:migrate:remote
   ```

   - Optional: `npm run db:seed -- --remote` loads fictional demo data. It asks for confirmation, and the jobs overwrite it as real data arrives.
4. Create an API token at *My Profile → API Tokens → Create Token*. Start from the **"Edit Cloudflare Workers"** template and add **Account → D1 → Edit**. Under **Zone Resources**, choose *Include → Specific zone →* `gitrepos.dpdns.org` (or *All zones from an account*): the template's **Zone → Workers Routes → Edit** is what lets the deploy attach the Custom Domains.
5. Find your **Account ID** in the dashboard sidebar (Workers & Pages → Overview).
6. First deploy:

   ```bash
   npm run deploy
   ```

   - The zone (`gitrepos.dpdns.org`) must be active on the same Cloudflare account and must have no DNS record for the apex or `www`: the Custom Domains create them.
   - The site is then at <https://gitrepos.dpdns.org>. `npm run redirect:deploy` deploys the Worker that 301s `gitrepos.gitrepos.workers.dev` and `www` there (CI does this after each verified deploy).
   - Using your own domain? Change `routes` in `wrangler.jsonc` and `redirect/wrangler.jsonc`, `SITE_URL` in `lib/site.ts`, `CANONICAL_ORIGIN` in `redirect/src/index.ts` and `SITE_URL` in `cron/wrangler.jsonc` (`tests/domain.test.ts` checks that they agree).

### 3. GitHub token (optional but recommended)

- Create a fine-grained PAT with **Public repositories (read-only)**. It needs no other permissions.
- Without it, Actions uses its built-in token, which allows 1,000 GraphQL points/hour per repo. That's enough for the defaults.

### 4. Gemini key (optional)

- Get a free key at <https://aistudio.google.com/apikey>.
- Without a key, every summary uses the template. Template summaries are retried with AI after 7 days.

### 5. GitHub Actions setup

In the repo, go to **Settings → Secrets and variables → Actions**.

| Secret | Value |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Account ID |
| `CLOUDFLARE_API_TOKEN` | token from step 2.4 |
| `D1_DATABASE_ID` | from `wrangler d1 create` |
| `GH_PAT` | optional, from step 3. The name can't start with `GITHUB_` |
| `GEMINI_API_KEY` | optional, from step 4 (summaries, digest intros, carousel copy, competitor notes) |
| `BUFFER_API_KEY` | for Instagram carousels (see "Buffer setup") |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` | for the weekly video and the reels' Shorts, from `npm run youtube:auth` (see "Long-form YouTube") |
| `CF_ANALYTICS_TOKEN` | optional, `/latest` visits in the learning report (see "Auto-learn loop") |

The site URL isn't a variable: it's `SITE_URL` in `lib/site.ts`. A leftover `NEXT_PUBLIC_SITE_URL` variable is ignored by the workflows and can be deleted.

| Variable (optional) | Default |
|---|---|
| `D1_DAILY_WRITE_BUDGET` | `80000` |
| `TRACKED_LIMIT` | `5000` |
| `MAX_PREBUILT_REPOS` | `5000` |
| `MAX_ASSET_FILES` | `18000` (drives the page budget and `cf:check`) |
| `NEXT_PUBLIC_CF_BEACON_TOKEN` | empty (no analytics script). Token of the Web Analytics site for `gitrepos.dpdns.org` |
| `NEXT_PUBLIC_ADSENSE_CLIENT` | empty (no ads.txt, no meta tag). AdSense publisher ID `ca-pub-…` (see [AdSense](#adsense)) |
| `ADSENSE_ENABLED` | `false`. `true` loads AdSense and turns on the ad slots in `config/ads.json` |
| `OG_MAX_RENDERS` / `OG_TIME_BUDGET_S` | `400` / `180` (new OG images rendered per hourly run) |
| `MIN_DAILY_STARS` | `3` |
| `SUMMARY_LIMIT` | `40` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` |

- **Permissions.** The workflows declare their own `permissions` (`contents: write` is used only to push the `data` branch, and the `social` branch for carousel images).
  - Checkout doesn't keep credentials (`persist-credentials: false`).
  - The data-branch push authenticates explicitly with the workflow's built-in token.
- **Kick off a run.** Go to **Actions → hourly → Run workflow**.
- **Before the Cloudflare secrets exist,** the workflows still run. They build star history on the `data` branch against a throwaway local D1, and skip deploying.
- **Expect thin lists at first.** Today needs about 24h of star history, Week about 7 days and Month about 30 days. Until then, gains are counted only from when tracking started, so lists fill in over the first few days.
- **Keepalive.** A monthly workflow re-enables the cron workflows, because GitHub disables them after 60 days without repository activity.

### 5b. Schedule token for the gitrepos-cron Worker

The Worker needs a GitHub token that can start workflows in this repo, and nothing else. Never paste it into a chat or commit it.

1. On GitHub, signed in as **moabbas7**: avatar → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Fill in:
   - **Token name:** `gitrepos-cron`
   - **Resource owner:** `moabbas7`
   - **Expiration:** 1 year (put a reminder in your calendar; `/health` shows `token: invalid` once it expires)
   - **Repository access:** *Only select repositories* → `moabbas7/gitrepos`
   - **Permissions → Repository permissions → Actions:** *Read and write*. *Metadata: Read-only* is added automatically. Leave everything else at *No access*.
3. **Generate token** and copy it.
4. In a terminal in this repo (wrangler must be logged in to the same Cloudflare account):

   ```bash
   npx wrangler secret put GITHUB_DISPATCH_TOKEN -c cron/wrangler.jsonc
   ```

   Paste the token at the hidden prompt. It goes straight to Cloudflare and survives later deploys.
5. Check `https://gitrepos-cron.gitrepos.workers.dev/health`: `token` should be `ok`, and within 10 minutes `lastDispatch` should show a `dispatched` row (and **Actions** a new `workflow_dispatch` run).

To rotate the token, repeat steps 1–4. To stop the Worker, `npx wrangler delete -c cron/wrangler.jsonc`; the GitHub cron backups then run on their own.

### 6. Running jobs locally

```bash
npm run job:ingest -- --hour=2026-11-23T14   # one GH Archive hour -> .data/branch/raw/hourly
npm run job:ingest                           # catch up the last 48h (max 6 hours per run)
npm run job:rank
npm run job:metadata                         # needs GITHUB_TOKEN
npm run job:snapshot
npm run job:prune
npm run job:summaries                        # Gemini if GEMINI_API_KEY is set, otherwise templates
npm run job:digests                          # weekly/monthly digests (idempotent)
npm run build:snapshot                       # .data/site.json for the site build
npm run build:static                         # public/ artifacts (add --no-og to skip OG images)
```

- **Which DB:** jobs use the **remote** D1 when `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `D1_DATABASE_ID` are all set. Otherwise they use the local D1.
- **Data files:** locally, these stay in `.data/branch`. Only CI (`DATA_PUSH=1`) pushes the `data` branch.

### 7. Tests

```bash
npm test          # vitest
npm run lint
npm run typecheck
```

The tests cover:
- the GH Archive parser
- ranking: all lists, ties, the Rising band, the New window, the HOT percentile, exclusions, the payload size guard
- the spam guard: every signal, levels, false-positive cases, and VIctory-NVIDIA's real signals scoring "hide"
- moderation: blocklist/allow by name and id, the spam review band, the snapshot filter, `/hidden.json`, CLI parsing, verdict sync from `rank`
- the site-wide content filter: the rules, the exceptions, real lures and false positives from the live data, and D1 rows through the snapshot to every surface (repo pages, rankings, `/lists`, digests, topics, search, sitemaps, badges, `/data`, OG images, `/latest`, `/hidden.json`)
- AdSense: the switches, `ads.txt`, the meta tag, `config/ads.json`, fixed-height slots, and the sidebar order
- star-history gains and the daily rollup
- rollup/prune: file retention, D1 retention, the budget guard blocking deletes, stale-repo pruning that keeps ranked repos, topics
- write-minimal repo sync
- the D1 REST client: parameter/statement chunking, retries, budget
- the Gemini fallback paths
- the domain: redirect Worker (path, query, 301), one canonical host across `lib/site.ts`, both wrangler configs and the cron Worker, and the preflight zone-permission probe
- the auto-learn loop: scoring, age and median normalisation, missing metrics, the 3-post minimum, the caps, the 70/30 pick, the switch, the insight and brief text, and the Excel sheets (nothing else in the workbook changes, retries, backups)
- competitors: the reader on saved pages with invented posts (never live Instagram), no login code, once a day, `robots.txt`, the medians, what Gemini may add, 90 days, dry run, and that a failure leaves the learning run unchanged
- the long-form video: topic rotation, price rules, script length and quotes, hook rules, intro length, captions, lip sync, render settings, samples, the YouTube payload, the mode gate, UK times, uploads and teasers against fake servers (never twice), the Worker's part, and a few-second render with real Remotion and ffmpeg (skipped where ffmpeg is missing; `longform.yml` runs it before each render)
- the schedule: slots, catch-up, no double dispatch, the data-branch queue rule, priority, stale re-dispatch, and the backup-cron gate
- the schema and seed, loaded into the real migrations on `node:sqlite`
- page selection and stable pages (priority, pins, budget, retirement, prune protection, first publication)
- early-days readiness, landing pages, related repos, search index, sitemaps, badges, the CC0 export, SEO helpers
- digests (ISO weeks, coverage, row picking, template intro)
- emitted artifacts: an empty snapshot builds cleanly, and no README text ever reaches the snapshot or `public/`
- deploy size: the honest freshness states, compact star history, cache slimming, coarse OG stars, date-only sitemap `lastmod`, and the build report's diff
- OG images: text sanitising, render cap, time budget, per-image timeout, shared-image fallbacks, and a real render of non-Latin descriptions with no font downloads

**CI** runs two jobs:
- **Empty data:** lint, typecheck, tests, and an empty-data build.
- **`build-realistic`:** seeds 600 repos (including Arabic, CJK and emoji descriptions), then runs the full `build:snapshot` → `build:static --strict-og` (cold cache, every image) → OpenNext → asset check path under time limits.

---

## Data and licences

- Sources are GitHub's API and [GH Archive](https://www.gharchive.org).
- Every repo links back to GitHub. We follow GitHub's API rate limits and send a descriptive User-Agent.
- Our computed trend data (rankings, counts) is CC0. GitHub content such as READMEs and avatars belongs to its owners and is **not** CC0.
- The `data` branch is machine-written. Each run replaces it with a single commit, so history doesn't grow. Only the `data` branch is ever force-pushed.

## Switching to ISR later (if you add a card)

1. Enable R2.
2. Swap `staticAssetsIncrementalCache` for the R2 incremental cache.
3. Add the DO queue in `open-next.config.ts` / `wrangler.jsonc`.
4. Add `revalidate` to pages.

The data layer doesn't change.

## Project layout

```
app/                  Next.js App Router: public pages, robots, badge fallback route
components/gr/        GitRepos design-system components (see DESIGN.md)
components/ui/        shadcn/ui primitives
lib/db/               Db interface, D1/sqlite adapters, public + server-only queries
lib/site-data/        snapshot types + pure page logic (selection, readiness, SEO, sitemap, search, badges)
lib/og/               OG image templates (rendered at build)
jobs/                 pipeline jobs (tsx) and jobs/lib shared logic
migrations/           D1 schema
scripts/              seed, build snapshot, emit static artifacts, asset-limit check
tests/                vitest
.github/workflows/    hourly, metadata, daily, ci, keepalive, hide-repo, longform, …
cron/                 gitrepos-cron Worker (schedule dispatcher) + the backup-cron gate
redirect/             "gitrepos" Worker: 301s gitrepos.gitrepos.workers.dev and www to gitrepos.dpdns.org
DESIGN.md             design system (colours from brand/logo.png)
```
