/** Shared carousel types. */

export type PostKind = "daily" | "weekly";

/** A repo as the carousel sees it (from D1 `repos` + star history). */
export interface SocialRepo {
  id: number;
  owner: string;
  name: string;
  description: string | null;
  summary: string | null;
  summarySource: "ai" | "template" | null;
  language: string | null;
  topics: string[];
  stars: number;
  /** Stars gained in the post's window (24h for dailies, Sat 00:00 → now for the recap). */
  gained: number;
  /** Dailies: daily gains, oldest → newest (7 points). Weekly: cumulative stars gained since
   * Saturday 00:00, sampled every 12 h (no partial-day dip). */
  spark: number[];
  avatarUrl: string | null;
  createdAt: string | null;
}

/** Copy for one repo slide + its caption paragraph. */
export interface RepoCopy {
  /** One-line summary on the slide (<= 110 chars). */
  line: string;
  /** 2–3 "why it's interesting" points (<= 60 chars each). */
  points: string[];
  /** Caption paragraph: starts with the repo name, <= 280 chars. */
  paragraph: string;
}

export interface PostCopy {
  /** Caption hook, 2–7 words, no trailing colon (added by the caption builder). */
  hook: string;
  /** Cover headline, 3–8 words; gradient words wrapped in [[double brackets]]. */
  headline: string;
  repos: RepoCopy[];
  source: "ai" | "template";
  /** Why the template was used (job logs). */
  fallbackReason?: string;
}

export interface PostSpec {
  id: string;
  kind: PostKind;
  /** Publish time (UTC instant). */
  slotAt: Date;
  /** Cover eyebrow, e.g. "TRENDING ON GITHUB · 13 DEC 2026". */
  eyebrow: string;
  repos: SocialRepo[];
}
