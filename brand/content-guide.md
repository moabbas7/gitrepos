# @gitrepos.si content guide

This guide covers the automated carousels. The code enforces every **must** below (`lib/social/caption.ts`, tested). Tunable lists such as hashtags and the content filter live in `config/social.json`.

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

0. **Repo count (must):** the daily (06:21 UK) features **exactly 5 repos**. The Friday 10:41 recap features **exactly 10**. It is never 3 or 4: if there aren't enough safe repos (after topping a daily up from the week list), the slot is skipped and logged. The safety rules are never relaxed.
1. **Hook (must):** a short, punchy phrase of **2–7 words ending in a colon**. It says what the post is about, not "Check this out:".
   - Good: "The repos developers starred overnight:", "Four tools that read your code for you:", "This week's biggest climbers:".
   - The first repo sentence follows the colon on the same line, like the reference.
2. **One short paragraph per repo (must),** in slide order. It starts with the repo's **name** as written on GitHub (e.g. "Sculta", not "wrong-nebula/sculta"; the owner is on the slide).
   - Then what it does: 1–2 sentences, with concrete features. At most **280 characters** per repo in a daily and about **196** in the 10-repo recap, so the caption stays within 2,200.
3. **CTA (must, exact text):** `Comment LINK for every link.` on its own line.
   - **Promo (must, exact text):** `Want your repo or product promoted next? DM us now.` on the line directly under the CTA, with no blank line between them (`config/social.json` → `promo`).
4. **Blank line, then exactly 5 hashtags (must),** lowercase, space-separated, on one line, nothing after them.
5. **Length (must):** 2,200 characters at most (Instagram's limit; TikTok photo posts allow more, so the same caption works on both).
6. **No URLs** in the caption. Instagram doesn't link them, and the CTA covers it.

**Weekly recap:** the same structure. The hook is always "Trending repos you missed this week:".

## 3. Hashtags

- **Fixed (always first):** `#opensource #github`.
- **Varied (3):** chosen from the approved list in `config/social.json` (`hashtags.pool`).
  - Each candidate scores one point per repo in the post whose language, topics or description match its triggers.
  - The top 3 win, with ties broken by list order.
  - Missing places are filled from `hashtags.fill` (`#developer #free #coding`).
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
- **Repos matching the content filter** (`config/social.json` → `contentFilter`): adult, gambling, cheats and cracks, pirated paid software.
- **Repos without a usable summary:** no AI summary, and a description that is under 4 words or mostly characters our fonts can't draw.
- **Recent repos:** a repo posted in the last 14 days, except in the Friday recap. A repo is never used twice on the same day.
