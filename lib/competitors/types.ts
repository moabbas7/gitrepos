export type CompetitorPostType = "reel" | "carousel" | "photo";

/** One public post as last read. Null = not public, never 0. */
export interface CompetitorPost {
  account: string;
  shortcode: string;
  type: CompetitorPostType;
  postedAt: string;
  caption: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  hashtags: string[];
  /** UK day of the reading. */
  day: string;
}

export interface ReadRow {
  source: string;
  status: "started" | "ok" | "partial" | "failed";
  method: string | null;
  posts: number;
  followers: number | null;
  reason: string | null;
}

export const igSource = (handle: string) => `instagram:${handle}`;
export const siteSource = (url: string) => `site:${new URL(url).host}`;
