/**
 * The draft test (Actions -> channels). TikTok: finds the channel, uploads real media, creates ONE
 * Buffer draft, reads it back and deletes it. YouTube (Shorts go straight to YouTube, not through
 * Buffer): checks the keys belong to the channel and shows the Short's title, description and upload
 * settings for the newest READY reel; nothing is uploaded. Nothing is scheduled or stored. Works in
 * any mode.
 */
import { redact } from "@/lib/reels/redact";
import { isFixture } from "@/lib/reels/rows";
import { check, type ReelsDeps } from "@/lib/reels/run";
import { getPost } from "@/lib/social/store";
import type { ChannelName } from "./config";
import { channelCheck, channelInput, contentProblem, uploadMedia, type ChannelDeps, type Content } from "./push";
import { channelProblem } from "./resolve";
import { photoContent, reelContent, type LoadSlides } from "./run";
import { shortBody, shortProblem, shortTag } from "./shorts";

export const DRAFT_TESTS = ["tiktok-carousel", "tiktok-reel", "youtube-reel"] as const;
export type DraftTest = (typeof DRAFT_TESTS)[number];

/** The newest stored carousel, or the newest READY reel in the log. */
async function sample(d: ChannelDeps, channel: ChannelName, photos: boolean, src: { load: LoadSlides; drive: ReelsDeps["drive"] }): Promise<{ id: string; content: Content }> {
  if (photos) {
    const row = await d.db.first<{ id: string }>("SELECT id FROM social_posts WHERE slide_urls <> '[]' AND caption IS NOT NULL ORDER BY slot_at DESC LIMIT 1");
    const p = row ? await getPost(d.db, row.id) : null;
    if (!p) throw new Error("no stored carousel has slide images yet: nothing to test with");
    return { id: p.id, content: await photoContent(d, { caption: p.caption!, title: String(p.meta.title ?? ""), slideUrls: p.slideUrls, launch: false }, src.load) };
  }
  const ready = (await src.drive.log()).filter((r) => r.status === "READY" && !isFixture(r)).sort((a, b) => b.date_uk.localeCompare(a.date_uk));
  if (!ready.length) throw new Error("the reels log has no READY reel to test with");
  const c = await check({ drive: src.drive }, { folder: ready[0].folder });
  if (c.kind !== "ok") throw new Error(c.kind === "blocked" ? c.reason : `${ready[0].folder} could not be read`);
  return { id: c.row.folder, content: reelContent(channel, c) };
}

/** YouTube: the keys' channel and what the Short would be. Uploads nothing. */
async function youtubeCheck(d: ChannelDeps, src: { load: LoadSlides; drive: ReelsDeps["drive"] }): Promise<boolean> {
  let error: string | null = null;
  try {
    if (!d.youtube) throw new Error("the YouTube keys are not set (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN)");
    await d.youtube.checkChannel(d.cfg.youtube.handle);
    d.report(`The YouTube keys belong to **@${d.cfg.youtube.handle}**.`);
    const s = await sample(d, "youtube", false, src);
    const problem = shortProblem(s.content);
    if (problem) throw new Error(problem);
    const body = shortBody(s.content, { tag: shortTag(s.id), categoryId: d.cfg.youtube.categoryId, publishAt: new Date(d.now().getTime() + 86_400_000) });
    d.report(`Short for **${s.id}**: title "${body.snippet.title}", category ${body.snippet.categoryId}, ${body.status.privacyStatus} with a publish time, not made for kids, tag \`${body.snippet.tags[0]}\`. Description as it would go out:\n\n\`\`\`\n${body.snippet.description}\n\`\`\`\n`);
  } catch (e) {
    error = redact(e);
  }
  d.report(error ? `\n**FAIL:** ${error}` : "\n**PASS:** youtube-reel is ready. Nothing was uploaded.");
  return !error;
}

export async function runDraftTest(d: ChannelDeps, test: DraftTest, src: { load: LoadSlides; drive: ReelsDeps["drive"] }): Promise<boolean> {
  if (test === "youtube-reel") return youtubeCheck(d, src);
  const channel: ChannelName = "tiktok";
  const started = d.now();
  /** The draft's id once Buffer has given one: from then on it must be deleted. */
  let id: string | null = null;
  let error: string | null = null;
  try {
    const buffer = d.buffer;
    if (!buffer) throw new Error("BUFFER_API_KEY is not set");
    const ch = await d.find(channel);
    d.report(`Found ${channel} **@${d.cfg[channel].handle}** in Buffer: channel id \`${ch.id}\`${d.cfg[channel].id ? " (matches config/channels.json)" : ` (put it in config/channels.json: ${channel}.id)`}.`);
    const s = await sample(d, channel, test === "tiktok-carousel", src);
    const problem = channelProblem(ch) ?? contentProblem(channel, s.content);
    if (problem) throw new Error(problem);
    const { text, title, media } = s.content;
    const assetIds = await uploadMedia(buffer, ch.organizationId, media, `draft-${s.id}`, d.sleep);
    d.report(`Uploaded **${s.id}**: ${media.kind === "video" ? "1 video" : `${assetIds.length} JPG slides`}. Title: "${title}". Caption as it would go out:\n\n\`\`\`\n${text}\n\`\`\`\n`);
    const r = await buffer.createPost(channelInput(ch, channel, { text, title, kind: media.kind, assetIds }, null));
    if (r.kind === "rejected") throw new Error(`Buffer refused the draft: ${r.message}`);
    if (r.kind === "ambiguous") {
      const mine = (await buffer.listPosts(ch.organizationId, ch.id, { status: ["draft"], createdAt: { start: new Date(started.getTime() - 60_000).toISOString() } })).filter((p) => p.text === text);
      if (mine.length === 1) id = mine[0].id;
      throw new Error(`unclear reply to the create call (${r.message}); ${id ? "the draft was found" : `${mine.length} matching drafts in Buffer: check Buffer's drafts by hand`}`);
    }
    id = r.id;
    const wrong = await channelCheck({ dueAt: null, media: assetIds.length })(await buffer.getPost(id));
    if (wrong) throw new Error(wrong);
    d.report(`Draft \`${id}\` read back: automatic publishing, all media attached.`);
  } catch (e) {
    error = redact(e);
  }
  if (id) {
    try {
      await d.buffer!.client.deletePost(id);
      d.report(`Draft \`${id}\` deleted again.`);
    } catch (e) {
      error = `${error ? `${error}. ` : ""}Draft ${id} could not be deleted (${redact(e)}): delete it in Buffer by hand`;
    }
  }
  d.report(error ? `\n**FAIL:** ${error}` : `\n**PASS:** ${test} works. Nothing was scheduled or published.`);
  return !error;
}
