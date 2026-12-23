/**
 * Captions and titles for TikTok and YouTube, made from the Instagram caption. There is no LINK
 * comment-to-DM on either, so that line becomes a pointer to /latest. Pure.
 */
import { normText } from "@/lib/reels/rows";
import { SITE_URL } from "@/lib/site";
import type { ChannelName } from "./config";

export const LINKS_URL = `${SITE_URL.replace(/^https?:\/\//, "")}/latest`;
export const LINKS_LINE = `All links: ${LINKS_URL}`;

export const TITLE_MAX = { youtube: 100, tiktok: 90 } as const;
export const TEXT_MAX = { photos: 4000, tiktokVideo: 2200, youtube: 5000 } as const;

/** Cut to at most `max` characters at a word boundary, without dangling punctuation. */
export function wholeWords(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1).lastIndexOf(" ");
  return (cut > 0 ? t.slice(0, cut) : t.slice(0, max)).replace(/[\s,;:–—-]+$/u, "");
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isTagLine = (l: string) => /^#\S+(\s+#\S+)*$/.test(l.trim());

/** Whether a line of hashtags, or hashtags at the end of a line, are in the text. */
const hasTags = (text: string) => text.split("\n").some((l) => /(^|\s)#\S+$/.test(l.trim()) && !/#\d+$/.test(l.trim()));

/** Adds the links line as its own paragraph above the first hashtags, or at the end without any. */
function addLinksLine(text: string): string {
  const lines = text.split("\n");
  let at = lines.findIndex(isTagLine);
  if (at < 0) {
    // Hashtags at the end of the last sentence: they move to their own line.
    const inline = /^(.*?\S)\s+(#\S+(?:\s+#\S+)*)$/.exec(lines[lines.length - 1]);
    if (inline) lines.splice(-1, 1, inline[1], inline[2]);
    at = inline ? lines.length - 1 : lines.length;
  }
  return [lines.slice(0, at).join("\n").trimEnd(), LINKS_LINE, lines.slice(at).join("\n")].filter(Boolean).join("\n\n");
}

/**
 * The caption with its "Comment LINK ..." sentence (or the reel's own keyword) replaced by the links
 * line. When there is none, or it stands below the hashtags, the links line goes above the hashtags
 * (wherever they start). Throws if a prompt to comment for the link is still there.
 */
export function withLinksLine(caption: string, keyword: string | null = null): string {
  const text = normText(caption);
  const words = [...new Set(["LINK", (keyword ?? "").trim()].filter(Boolean))].map(esc).join("|");
  const ask = new RegExp(`(?<=^|[.!?]\\s+)[^.!?\\n]*\\bcomment\\s+(?:the\\s+word\\s+)?["'“”‘’]?(?:${words})(?![\\p{L}\\p{N}])[^.!?\\n]*[.!?]?`, "gimu");
  let used = false;
  let out = text.replace(ask, (_, at: number) => {
    if (used || hasTags(text.slice(0, at))) return "";
    used = true;
    return LINKS_LINE;
  });
  if (!used) out = addLinksLine(normText(out.replace(/\n{3,}/g, "\n\n")));
  if (new RegExp(`\\b[Cc]omment\\b[^\\n]*(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, "u").test(out)) {
    throw new Error("the caption still asks people to comment for the link");
  }
  return normText(out);
}

/** YouTube refuses < and > in titles and descriptions. */
const noAngles = (s: string) => s.replace(/[<>]/g, "").replace(/ {2,}/g, " ");

export interface ChannelText {
  text: string;
  /** YouTube: the video title. TikTok: used on photo posts only. */
  title: string;
}

export function channelText(channel: ChannelName, caption: string, o: { keyword?: string | null; title?: string; photos?: boolean } = {}): ChannelText {
  let text = withLinksLine(caption, o.keyword);
  let title = o.title || (normText(caption).split("\n")[0] ?? "");
  if (channel === "youtube") {
    text = noAngles(text);
    title = noAngles(title);
    if (!/(^|\s)#shorts(?=\s|$)/i.test(text)) {
      const lines = text.split("\n");
      text = isTagLine(lines[lines.length - 1]) ? `${text} #shorts` : `${text}\n\n#shorts`;
    }
  }
  title = wholeWords(title, TITLE_MAX[channel]);
  const max = channel === "youtube" ? TEXT_MAX.youtube : o.photos ? TEXT_MAX.photos : TEXT_MAX.tiktokVideo;
  if (text.length > max) throw new Error(`the caption is ${text.length} characters (${channel} allows ${max})`);
  if (channel === "youtube" && !title) throw new Error("the caption has no first line to use as the title");
  return { text, title };
}
