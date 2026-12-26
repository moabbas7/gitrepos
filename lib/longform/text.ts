/** Teaser captions and hashtags. Pure. */
import { withLinksLine } from "@/lib/channels/copy";
import { pickHashtags } from "@/lib/social/caption";
import { SOCIAL } from "@/lib/social/config";
import type { SocialRepo } from "@/lib/social/types";
import type { Script } from "./script";
import type { TeaserChannel } from "./store";

const asSocial = (s: Script): SocialRepo[] =>
  s.repos.map((r) => ({ id: r.id, owner: r.owner, name: r.name, description: r.short, summary: null, summarySource: null, language: r.language, topics: [], stars: r.stars, gained: r.gained, spark: [], avatarUrl: null, createdAt: null }));

export const hashtagText = (s: Script) =>
  pickHashtags(asSocial(s), SOCIAL.hashtags)
    .map((t) => `#${t.replace(/^#/, "")}`)
    .join(" ");

/** Instagram keeps the comment-LINK line (its DM leads to /latest); TikTok gets the links line instead. */
export function teaserCaption(s: Script, channel: TeaserChannel, youtubeHandle: string): string {
  const ig = [
    s.teaser[0].text,
    s.repos
      .slice(0, 3)
      .map((r, i) => `${i + 1}. ${r.name}: ${r.short}`)
      .join("\n"),
    `The full video, with all ${s.repos.length} and how to try them, is on YouTube: @${youtubeHandle}`,
    ...(s.disclaimer ? [s.disclaimer] : []),
    SOCIAL.cta,
    hashtagText(s),
  ].join("\n\n");
  return channel === "instagram" ? ig : withLinksLine(ig);
}
