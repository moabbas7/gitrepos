# @gitrepos.si content guide

This guide covers the automated posts: carousels, launch posts (§7) and the promo Story (§8). **Carousels: three a week** — the daily themed carousel on Monday and Wednesday at 06:21 UK, and the Friday 10:41 recap. No carousel on Tuesday, Thursday, Saturday or Sunday; those days get a second reel at 06:21 instead (the evening reel at 20:42 runs every day). Launch posts come on top, only when there is real news. The code enforces every **must** below (`lib/social/caption.ts`, `lib/social/themes.ts`, `lib/launches/`, tested). Tunable lists such as hashtags and the content filter live in `config/social.json`.

## 1. Voice

- **Plain English.** Write it as if telling a developer friend what the repo does. Concrete features beat adjectives.
- **No jargon** unless it's the thing itself (e.g. "MCP server" is fine when that's the feature). **No emojis** anywhere, in captions or slides. No hype words: *revolutionary, game-changing, insane, must-have, 🔥*.
- **Never invent.** Only say what the repo's description, README excerpt or our numbers show.
- **Reference caption** (the style everything follows):

  > The diagram nobody drew: Floorplan has Claude Code or Codex read your codebase and draw an interactive map - every part, file and request named in plain English, every connection shown, even across repos. Zoom from the whole app to one file, start from a screen, or ask the map a question. Comment MAP for the repo.
  >
  > #opensource #github #ai #free #developer

## 2. Caption structure

```
<Hook>: <repo 1 sentence>

<repo 2 sentence>

<repo 3 sentence>

<repo 4 sentence>

<repo 5 sentence>

Comment LINK for every link.
Want your repo or product promoted next? DM us now.

#opensource #github #tag3 #tag4 #tag5
```

0. **Repo count (must):** the daily themed carousel (Mon + Wed 06:21 UK) features **exactly 5 repos**. The Friday 10:41 recap features **exactly 10**. It is never 3 or 4: if there aren't enough safe repos (after topping a daily up from the week list), the slot is skipped and logged. The safety rules are never relaxed.
1. **Hook (must):** a short, punchy phrase of **2–7 words ending in a colon** (theme days: 3–10 words, see §6). It says what the post is about, not "Check this out:".
   - Good: "The repos developers starred overnight:", "Four tools that read your code for you:", "This week's biggest climbers:".
   - The first repo sentence follows the colon on the same line, like the reference.
2. **One short paragraph per repo (must),** in slide order. It starts with the repo's **name** as written on GitHub (e.g. "Sculta", not "wrong-nebula/sculta"; the owner is on the slide).
   - Then what it does: 1–2 sentences, with concrete features. At most **280 characters** per repo in a daily and about **196** in the 10-repo recap, so the caption stays within 2,200.
3. **CTA (must, exact text):** `Comment LINK for every link.` on its own line.
   - **Promo (must, exact text):** `Want your repo or product promoted next? DM us now.` on the line directly under the CTA, with no blank line between them (`config/social.json` → `promo`).
4. **Blank line, then exactly 5 hashtags (must),** lowercase, space-separated, on one line, nothing after them.
5. **Length (must):** 2,200 characters at most (Instagram's limit; TikTok and YouTube allow at least as much).
6. **No URLs** in the caption. Instagram doesn't link them, and the CTA covers it.

**TikTok and YouTube** get the same caption, changed by code (`lib/channels/copy.ts`), so nothing extra has to be written:
- The CTA line becomes `All links: gitrepos.dpdns.org/latest`. The promo line and the hashtags stay. A caption without a CTA line gets the links line above its hashtags.
- TikTok's photo title is the post's title, or the first caption line (max 90 characters). Its last slide says "All links: gitrepos.dpdns.org/latest".
- YouTube's title is the first caption line, cut at a whole word (max 100 characters), and `#shorts` is added. A reel's first line should therefore make sense on its own.
- A reel video shouldn't say "Comment LINK" on screen: that can't be changed for TikTok and YouTube.

**Weekly recap:** the same structure. The hook is always "Trending repos you missed this week:".

## 3. Hashtags

- **Fixed (always first):** `#opensource #github`.
- **Varied (3):** chosen from the approved list in `config/social.json` (`hashtags.pool`).
  - Each candidate scores one point per repo in the post whose language, topics or description match its triggers.
  - The top 3 win, with ties broken by list order.
  - Missing places are filled from `hashtags.fill` (`#developer #free #coding`).
- **Launch posts (§7)** always use `#opensource #github #ai #developer #coding`, never language tags.
- Gemini never writes hashtags.

## 4. Slides

1080×1350 PNG. Colours, type and style come from DESIGN.md: black canvas, white at the opacity ladder, the logo gradient as light, Geist / Inter / JetBrains Mono.

| Slide | Copy rules |
|---|---|
| **Cover** | Eyebrow `TRENDING ON GITHUB · 13 DEC 2026` (weekly: `THIS WEEK'S TOP 10 · SAT 5 DEC – FRI 11 DEC`). **Headline:** see "Cover headline" below. Avatars of the repos underneath |
| **Repo** | Rank, `owner/name` in mono, avatar.<br>**One-line summary:** at most 110 characters, so it fits on 2 lines at 34px.<br>**2–3 "why it's interesting" points:** each at most 60 characters, starting with a verb or a number, e.g. "Runs a CAD kernel from the command line".<br>**Stat pills:** ★ stars, ▲ +gained (24h, or Sat–Fri for the recap), language. Then a sparkline, up to 4 topic tags and `github.com/owner/name` |
| **CTA** | "Comment **LINK** for every link" · "Full list at gitrepos.dpdns.org" · "Follow @gitrepos.si" · "Get your repo featured from £2.99" (price from `config/prices.json`, story, GBP) |
| **Footer** (every slide) | Logo + `@gitrepos.si` on the left, slide dots on the right |

**Slide count:** cover + 5 repos + CTA = **7 slides** for a daily; cover + 10 repos + CTA = **12 slides** for the recap.

### Cover headline (must)

- **List-style, with the number first** (dailies): the first word is the repo count, `5`. It is 3–8 words, sentence case, with no full stop, and 1–2 words in gradient.
- **Never** the words *star*, *stars*, *starred* or *starring*.
- **Angles rotate.** Gemini picks the one that honestly fits the repos. The template fallback rotates through the safe angles by day and slot, so consecutive posts differ.
  - Daily: "5 GitHub repos you shouldn't miss today", "5 open-source tools trending today", "5 GitHub repos worth a look today", "5 open-source projects taking off today".
  - Friday recap: always **"Trending repos you missed this week"** ("missed" in gradient). It is the cover headline and the caption hook, the one exception to the number-first rule. Gemini still writes the repo copy.
  - **Money angle,** "5 repos that can make you money": **only** when every repo in the post genuinely helps people earn (monetisation, side projects, trading, freelancing, payments, e-commerce). In code, every repo's own name, description, summary or topics must contain a word from `config/social.json` → `moneyWords`. Otherwise no headline or hook may promise money, earnings or income. The template never uses it.

- Text that doesn't fit first steps down in size, then is shortened at a word boundary with "…". Nothing overflows.
- Non-Latin text the fonts can't draw is removed. A summary that is mostly non-Latin isn't used.

## 5. What we never post

- **Repos that fail the guard:** spam-hidden (score ≥ 6), review band (4–5), unscored, or on the blocklist.
- **Repos matching the content filter** (`config/social.json` → `contentFilter`, plus the lure templates in `lib/content-filter.ts`): adult and uncensored AI, gambling, cheats and cracks, pirated paid software, download lures.
- **Repos without a usable summary:** no AI summary, and a description that is under 4 words or mostly characters our fonts can't draw.
- **Recent repos:** a repo posted in the last 14 days, except in the Friday recap. A repo is never used twice on the same day.

## 6. Daily themes (Monday and Wednesday 06:21)

One theme per themed carousel (Monday and Wednesday), in this order, never the same one twice in a row. Once enough posts can be compared, themes that do well come up more often (README, "Auto-learn loop"); every rule below still applies. Topics, words, hooks and exclusions are in `config/themes.json`. The Friday 10:41 recap has no theme.

1. Trending today · 2. Claude, plugins & MCP · 3. Free alternatives to paid apps · 4. Make money & side hustles · 5. AI agents, self-hosted & dev tools · 6. ChatGPT & Meta AI · 7. Hidden gems · 8. Build your own X · 9. Automate your work · 10. Learn to code & career · 11. Design & UI · 12. Privacy & security · 13. Mac & iPhone apps · 14. Games & game engines · 15. Ethical hacking & security

- **Repos (must):** exactly 5 that fit the theme by GitHub topic or by their own name/description, gaining stars both today and this week, one per owner. At least 1,000 stars and 90 days old (hidden gems: 500–10,000 stars, 60 days). Everything in §5 still applies. A theme that can't fill 5 is passed over for the next one.
- **Hooks (must):** list-style, 3–10 words, at most 60 characters, and varied. They needn't start with the number, but any number must be 5. Examples: "5 Claude Code plugins you should know about", "Free alternatives to apps you pay for", "Make money while you sleep with these 5 repos", "5 hacking tools security pros actually use". Gemini writes them within these rules; otherwise the theme's own hooks are used in turn. Trending today keeps the rules in §4.
- **Never** *star, stars, starred, starring*, and never an amount of money ("$5,000 a month"), in any theme.
- **Make money:** hooks may talk about making money. No crypto, trading, gambling, MLM, bulk messaging or scraping-for-spam tools. Other themes never promise money.
- **Games:** open-source games, engines and game-making tools only. No cheats, aimbots, hacks or mods for online games, emulators, console ports or piracy.
- **Ethical hacking:**
  - Repos come **only** from the hand-checked list in `config/themes.json` (`only`). Add a repo there only if it is an established, legitimate security or learning project.
  - Never malware, RATs, stealers, keyloggers, phishing kits, DDoS tools, account or password crackers aimed at real services, carding or spyware.
  - No hook may promise hacking other people's accounts, phones or devices.
  - **Disclaimer (must, exact text),** on the cover and in the caption, as its own paragraph above the CTA: `For educational purposes only. Only test systems you own or have permission to test.`

## 7. Launch posts

One extra carousel, at most once a day, when Claude/Anthropic, OpenAI or Canva launches something big. Sources and times: `config/launches.json`.

- **Only real launches:** a new product, model or major feature that is out now (beta counts). No rumours, leaks, "reportedly", plans, opinion, funding, customer stories or settings changes. The item's own title must name the product (if Gemini names another one it is asked once more, then an official "Introducing X" title counts as naming X), and a news article must also name the company.
- **Facts only from the source (must):** every line is backed by a word-for-word quote from the announcement, and its numbers and names must be in the source. Anything else is dropped. With fewer than 2 checked features there is no post.
- **Slides:** cover "Claude just launched X" · what it is · key features (2–4) · how to try it · related repos (only if some pass §5) · CTA. Text only: no company logos or screenshots.
- **Caption:** the same facts, then `Source: <link>` (plain text, the only URL allowed), the CTA and promo line, 5 hashtags.
- **Time:** 09:00–21:30 UK, at least 1 hour from every other post. Found too late: the next morning, if it is still under 24 hours old. One post per launch, whichever source reports it.

## 8. Promo Story

Every day at 12:00 UK: one image, 1080×1920, four designs in turn (`lib/story/slides.tsx`). The text is in the image, nothing else is added in Buffer (no text, stickers, links or music):

> Promote your GitHub repo or product · Stories from $2.99 · DM @gitrepos.si

The price comes from `config/prices.json` (story, USD).

## 9. Weekly long-form video

One narrated video a week on YouTube, 10–12 minutes, Sunday 17:00 UK. Rules in code: `lib/longform/`.

- **Topics:** free alternatives to paid apps, best open-source X, trending this week, our daily themes (§6). Never launches or news. Never last week's format; no repo twice in 60 days. §5 applies, and §6 for theme videos: a hacking video says, shows and writes the disclaimer.
- **Facts only from the source (must):** every line is backed by a word-for-word quote from the README, GitHub's data or a stored pricing page.
- **Money (must):** only prices read from the paid tool's own pricing page in the last 7 days, always with plan name and source. No total with fewer than 3. "Saved" means one person's monthly price × 12.
- **Hook (must):** the strongest checked claim comes first and is on screen within 3 seconds. No greeting, no channel intro, no "in this video". First tool after 20 seconds at most. The claim counts only tools whose price we checked.
- **Structure:** claim · how they were picked · one chapter per repo (the problem it solves, what it does, who it's for, how to try it) · one re-hook halfway, true by GitHub's numbers · recap · call to action with `gitrepos.dpdns.org` and `gitrepos.dpdns.org/promote`.
- **Presenter:** our cat, drawn in the brand colours only, with the orbit ring from the logo. Large in the opening, chapter starts and outro, small in the corner otherwise. It is its own character: never GitHub's Octocat or a copy of it.
- **Look:** black, white and the brand gradient, as on the slides. Something changes every 3–6 seconds. Highlights only on the README text that backs the line. Real screenshots only; no logos of paid tools.
- **Voice:** Kokoro `af_heart`. The description always says the narration is an AI voice.
- **Teaser:** 30–45 s, vertical, hook + top 3, on Instagram (LINK line) and TikTok ("All links" line) only, never as a YouTube Short.
