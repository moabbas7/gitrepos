/**
 * Browser part of the long-form job: official pricing pages (text) and pictures of the GitHub pages.
 * Runs in a step without any secret, because it opens other people's pages. Repo pages may only load
 * from GitHub's own hosts. A page that fails is left out; the video then shows our own cards.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import type { ReadmeShot } from "@/lib/longform/build";
import { pool } from "@/lib/longform/render";
import type { PaidTool, PricePage } from "@/lib/longform/prices";

const GITHUB = /^(?:github\.com|[a-z0-9-]+\.githubassets\.com|[a-z0-9-]+\.githubusercontent\.com|github-production-user-asset-[a-z0-9-]+\.s3\.amazonaws\.com)$/;
const onGithub = (u: string) => {
  try {
    const url = new URL(u);
    return url.protocol === "data:" || url.protocol === "blob:" || (url.protocol === "https:" && GITHUB.test(url.hostname));
  } catch {
    return false;
  }
};
const why = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].slice(0, 160);

export async function pricePages(ctx: BrowserContext, tools: readonly PaidTool[], log: (m: string) => void): Promise<PricePage[]> {
  const read = async (t: PaidTool): Promise<PricePage | null> => {
    const page = await ctx.newPage();
    try {
      const res = await page.goto(t.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(5_000);
      const text = await page.evaluate(() => document.body.innerText);
      log(`${t.name}: ${page.url()} (HTTP ${res?.status() ?? "?"}, ${text.length} characters)`);
      return { tool: t.name, url: page.url(), status: res?.status() ?? 0, text: text.slice(0, 60_000), fetchedAt: new Date().toISOString() };
    } catch (e) {
      log(`${t.name}: ${t.url} could not be read: ${why(e)}`);
      return null;
    } finally {
      await page.close();
    }
  };
  return (await pool(tools.map((t) => () => read(t)), 3)).filter((p) => p !== null);
}

/** Height of the README picture, and the empty margin around it, in CSS pixels. */
const README_MAX = 3600;
const MARGIN = 24;

/** The README as one tall picture with the places of its text blocks, so the video can show the sentence behind a line. */
async function readmeShot(page: Page, readme: Locator, id: number, dir: string): Promise<ReadmeShot | null> {
  const box = await readme.boundingBox();
  if (!box || box.width < 400 || box.height < 200) return null;
  const top = box.y + (await page.evaluate(() => window.scrollY));
  const height = Math.min(box.height, README_MAX);
  const blocks = await readme.evaluate(
    (el, max) => {
      const o = el.getBoundingClientRect();
      return [...el.querySelectorAll<HTMLElement>("h1,h2,h3,p,li,td,blockquote")]
        .filter((e) => !e.querySelector("p,li,table"))
        .map((e) => ({ r: e.getBoundingClientRect(), text: e.innerText.replace(/\s+/g, " ").trim().slice(0, 900) }))
        .filter(({ r, text }) => text.length >= 12 && r.height >= 12 && r.height <= 330 && r.width >= 120 && r.bottom - o.top <= max)
        .map(({ r, text }) => ({ x: r.x - o.x, y: r.y - o.y, w: r.width, h: r.height, text }));
    },
    height,
  );
  const clip = { x: Math.max(0, box.x - MARGIN), y: Math.max(0, top - MARGIN), width: box.width + 2 * MARGIN, height: height + 2 * MARGIN };
  const file = `${id}-readme.png`;
  await page.screenshot({ path: join(dir, file), clip, fullPage: true });
  return { file, width: clip.width, height: clip.height, blocks: blocks.map((b) => ({ ...b, x: b.x + box.x - clip.x, y: b.y + top - clip.y })) };
}

/** Saves up to 4 pictures as <id>-<n>.png (the repo page, its README, big README images) and the tall README. */
export async function repoShots(ctx: BrowserContext, r: { id: number; owner: string; name: string }, dir: string, log: (m: string) => void): Promise<{ files: string[]; readme: ReadmeShot | null }> {
  let tall: ReadmeShot | null = null;
  const files: string[] = [];
  const page = await ctx.newPage();
  const save = (bytes: Buffer) => {
    const f = `${r.id}-${files.length + 1}.png`;
    writeFileSync(join(dir, f), bytes);
    files.push(f);
  };
  try {
    await page.route("**/*", (route) => (onGithub(route.request().url()) ? route.continue() : route.abort()));
    const res = await page.goto(`https://github.com/${r.owner}/${r.name}`, { waitUntil: "load", timeout: 45_000 });
    if (res?.status() !== 200) throw new Error(`HTTP ${res?.status()}`);
    await page.waitForTimeout(2_000);
    save(await page.screenshot());
    const readme = page.locator("article.markdown-body").first();
    if (await readme.count()) {
      const images = await readme.evaluate((el) =>
        [...el.querySelectorAll("img")]
          .filter((i) => i.naturalWidth >= 600 && i.naturalHeight >= 300 && i.naturalWidth / i.naturalHeight < 3.2)
          .map((i) => i.currentSrc || i.src)
          .slice(0, 2),
      );
      await readme.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 24));
      await page.waitForTimeout(1_200);
      save(await page.screenshot());
      try {
        tall = await readmeShot(page, readme, r.id, dir);
      } catch (e) {
        log(`${r.owner}/${r.name}: no README picture: ${why(e)}`);
      }
      const { default: sharp } = await import("sharp");
      for (const src of images.filter(onGithub)) {
        try {
          const img = await ctx.request.get(src, { timeout: 20_000, maxRedirects: 3 });
          const bytes = await img.body();
          // The first frame of a GIF; anything sharp can't read is skipped.
          if (img.ok() && onGithub(img.url()) && bytes.length < 15e6) save(await sharp(bytes, { limitInputPixels: 60e6 }).resize(2400, 2400, { fit: "inside", withoutEnlargement: true }).png().toBuffer());
        } catch (e) {
          log(`${r.owner}/${r.name}: a README image was skipped: ${why(e)}`);
        }
      }
    }
  } catch (e) {
    log(`${r.owner}/${r.name}: ${why(e)}`);
  } finally {
    await page.close();
  }
  log(`${r.owner}/${r.name}: ${files.length} pictures${tall ? `, README with ${tall.blocks.length} text blocks` : ""}`);
  return { files, readme: tall };
}

export async function capture(input: { tools: readonly PaidTool[]; repos: readonly { id: number; owner: string; name: string }[] }, dir: string, log: (m: string) => void): Promise<{ pages: PricePage[]; shots: Record<number, string[]>; readmes: Record<number, ReadmeShot | null> }> {
  mkdirSync(dir, { recursive: true });
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ channel: "chrome" });
    const plain = await browser.newContext({ locale: "en-US", timezoneId: "America/New_York", viewport: { width: 1440, height: 1000 } });
    const pages = input.tools.length ? await pricePages(plain, input.tools, log) : [];
    await plain.close();
    const gh = await browser.newContext({ locale: "en-US", colorScheme: "dark", viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.875, serviceWorkers: "block" });
    const shots: Record<number, string[]> = {};
    const readmes: Record<number, ReadmeShot | null> = {};
    await pool(
      input.repos.map((r) => async () => {
        const got = await repoShots(gh, r, dir, log);
        shots[r.id] = got.files;
        readmes[r.id] = got.readme;
      }),
      3,
    );
    return { pages, shots, readmes };
  } finally {
    await browser?.close();
  }
}
