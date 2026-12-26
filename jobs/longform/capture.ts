/**
 * Browser part of the long-form job: official pricing pages (text) and pictures of the GitHub pages.
 * Runs in a step without any secret, because it opens other people's pages. Repo pages may only load
 * from GitHub's own hosts. A page that fails is left out; the video then shows our own cards.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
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

/** Saves up to 4 pictures as <id>-<n>.png: the repo page, its README, and big README images. */
export async function repoShots(ctx: BrowserContext, r: { id: number; owner: string; name: string }, dir: string, log: (m: string) => void): Promise<string[]> {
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
  log(`${r.owner}/${r.name}: ${files.length} pictures`);
  return files;
}

export async function capture(input: { tools: readonly PaidTool[]; repos: readonly { id: number; owner: string; name: string }[] }, dir: string, log: (m: string) => void): Promise<{ pages: PricePage[]; shots: Record<number, string[]> }> {
  mkdirSync(dir, { recursive: true });
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ channel: "chrome" });
    const plain = await browser.newContext({ locale: "en-US", timezoneId: "America/New_York", viewport: { width: 1440, height: 1000 } });
    const pages = input.tools.length ? await pricePages(plain, input.tools, log) : [];
    await plain.close();
    const gh = await browser.newContext({ locale: "en-US", colorScheme: "dark", viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.875, serviceWorkers: "block" });
    const shots: Record<number, string[]> = {};
    await pool(input.repos.map((r) => async () => void (shots[r.id] = await repoShots(gh, r, dir, log))), 3);
    return { pages, shots };
  } finally {
    await browser?.close();
  }
}
