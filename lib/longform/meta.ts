/** What goes on YouTube with the video: description, tags and the videos.insert body. Pure. */
import { hashtagText } from "./text";
import type { Gate } from "./config";
import { perYear, usd } from "./prices";
import { PROMOTE, SITE_HOST, type Script } from "./script";
import { clock, segmentStarts, type Timings } from "./timeline";

/** YouTube refuses < and > and counts bytes. */
const clean = (s: string) => s.replace(/[<>]/g, "");
export const DESCRIPTION_MAX_BYTES = 5000;
const MIN_CHAPTER_SEC = 10;

/** The tag that finds a week's video again when an upload's answer was lost. */
export const uploadTag = (id: string, mode: string) => `gitrepos-${id}-${mode}`;

export interface ChapterMark {
  at: number;
  label: string;
}

/** YouTube shows chapters when the first is 0:00, there are three or more, and each lasts 10 s. */
export function chapterMarks(s: Script, t: Timings): ChapterMark[] {
  const starts = segmentStarts(s, t);
  const out: ChapterMark[] = [];
  s.segments.forEach((seg, i) => {
    const label = seg.kind === "intro" ? "Intro" : seg.kind === "recap" ? "Recap" : seg.kind === "cta" ? "More from GitRepos" : s.repos[seg.repo!].name;
    const end = starts[i + 1] ?? t.total;
    if (end - starts[i] >= MIN_CHAPTER_SEC) out.push({ at: Math.floor(starts[i]), label: clean(label) });
  });
  return out;
}

export function description(s: Script, t: Timings): string {
  const prices = s.repos.flatMap((r) => (r.price ? [r.price] : []));
  const parts = [
    `${s.repos.length} open-source projects, what each one does, who it is for and how to try it.`,
    ...(s.disclaimer ? [s.disclaimer] : []),
    `Every link, plus what is trending on GitHub right now: https://${SITE_HOST}\nPromote your project: https://${PROMOTE}`,
    `Chapters\n${chapterMarks(s, t).map((c) => `${clock(c.at)} ${c.label}`).join("\n")}`,
    `Repos in this video\n${s.repos.map((r, i) => `${i + 1}. ${r.owner}/${r.name}: https://github.com/${r.owner}/${r.name}`).join("\n")}`,
    ...(prices.length
      ? [`Prices (one person, from the official pricing pages)\n${[...new Map(prices.map((p) => [p.tool, p])).values()].map((p) => `${p.tool} ${p.plan}: ${p.startsAt ? "from " : ""}${usd(p.usdMonth)} a month${p.billed === "annual" ? " billed annually" : ""}, ${usd(perYear(p))} a year. ${p.url} (read ${p.fetchedAt.slice(0, 10)})`).join("\n")}`]
      : []),
    "Narrated with an AI voice. The facts come from each project's own README and GitHub page.",
    hashtagText(s),
  ];
  return clean(parts.join("\n\n"));
}

export function tags(s: Script, own: string): string[] {
  const all = [own, "open source", "github", "github repos", "free software", "developer tools", s.subject.toLowerCase(), ...s.repos.map((r) => r.name)].map((t) => clean(t).replace(/,/g, " ").trim()).filter(Boolean);
  const out: string[] = [];
  let size = 0;
  for (const t of new Set(all)) {
    // YouTube's 500 characters count the commas, and quotes around tags with spaces.
    const n = t.length + (t.includes(" ") ? 2 : 0) + 1;
    if (size + n > 480) break;
    size += n;
    out.push(t);
  }
  return out;
}

export interface InsertBody {
  snippet: { title: string; description: string; tags: string[]; categoryId: string; defaultLanguage: string; defaultAudioLanguage: string };
  status: { privacyStatus: "private" | "public"; publishAt?: string; selfDeclaredMadeForKids: false; containsSyntheticMedia: false; embeddable: true; license: "youtube" };
  paidProductPlacementDetails: { hasPaidProductPlacement: false };
}

/**
 * Always private: YouTube itself makes a live video public at `publishAt`.
 * containsSyntheticMedia is for realistic fakes of people, places or events. This is real
 * screenshots with a narrator, so it is false, and the description says the voice is AI.
 */
export function insertBody(s: Script, t: Timings, o: { gate: Gate; publishAt: Date; tag: string; categoryId: string }): InsertBody {
  if (!o.gate.uploads) throw new Error("a dry run has nothing to upload");
  const text = description(s, t);
  const bytes = Buffer.byteLength(text);
  if (bytes > DESCRIPTION_MAX_BYTES) throw new Error(`the description is ${bytes} bytes (YouTube allows ${DESCRIPTION_MAX_BYTES})`);
  return {
    snippet: { title: clean(s.title), description: text, tags: tags(s, o.tag), categoryId: o.categoryId, defaultLanguage: "en", defaultAudioLanguage: "en" },
    status: { privacyStatus: "private", ...(o.gate.publishes ? { publishAt: o.publishAt.toISOString() } : {}), selfDeclaredMadeForKids: false, containsSyntheticMedia: false, embeddable: true, license: "youtube" },
    paidProductPlacementDetails: { hasPaidProductPlacement: false },
  };
}
