export type Platform = "instagram" | "tiktok" | "youtube";
export const PLATFORMS: readonly Platform[] = ["instagram", "tiktok", "youtube"];
export const PLATFORM_LABEL: Record<Platform, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };
export type PostType = "carousel" | "recap" | "launch" | "reel" | "story";

/** What a network reported. A missing key means "not reported", never zero. */
export interface Metrics {
  views?: number;
  reach?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  follows?: number;
  /** Seconds. */
  avgWatch?: number;
  /** Minutes. */
  totalWatch?: number;
}
export type MetricName = keyof Metrics;

export interface Features {
  /** Carousel theme id, or the caption topic of a reel or launch (same ids). */
  theme: string | null;
  hookStyle: string | null;
  title: string | null;
  repos: string[];
  topics: string[];
  languages: string[];
  /** UK local HH:MM. */
  time: string;
  captionLength: number;
  slides: number;
  /** Reels: Instinct's folder and the reel's UK date. */
  folder?: string;
  dateUk?: string;
}

/** One post on one platform. */
export interface LearnPost {
  bufferId: string;
  postId: string;
  platform: Platform;
  type: PostType;
  sentAt: string;
  features: Features;
  metrics: Metrics | null;
  metricsUpdatedAt: string | null;
  score: number | null;
}
