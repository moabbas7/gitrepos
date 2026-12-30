/** config/channels.json, validated. Only Mir edits `mode`; no code writes the file. */
import channelsJson from "@/config/channels.json";

export type ChannelName = "tiktok" | "youtube";
export const CHANNEL_NAMES: readonly ChannelName[] = ["tiktok", "youtube"];
export type ChannelMode = "draft" | "live";

export interface ChannelSettings {
  mode: ChannelMode;
  /** Without the @. */
  handle: string;
  /** The channel's name in Buffer, matched exactly when no channel there shows the handle. */
  name?: string;
  /** Buffer channel id once known; the handle must still match. */
  id: string | null;
}

export interface ChannelsConfig {
  tiktok: ChannelSettings & { maxImages: number };
  /**
   * Shorts are uploaded with the YouTube Data API (lib/channels/shorts.ts), not through Buffer; `name`
   * and `id` are only used to read the channel's stats from Buffer (lib/learning).
   */
  youtube: ChannelSettings & { categoryId: string; maxPerUkDay: number };
}

export function parseChannelsConfig(raw: unknown): ChannelsConfig {
  const c = raw as Partial<ChannelsConfig> | null;
  const errors: string[] = [];
  for (const name of CHANNEL_NAMES) {
    const s = c?.[name];
    if (!s) {
      errors.push(`${name} is missing`);
      continue;
    }
    if (s.mode !== "draft" && s.mode !== "live") errors.push(`${name}.mode must be "draft" or "live" (got ${JSON.stringify(s.mode)})`);
    if (typeof s.handle !== "string" || !/^[A-Za-z0-9._-]+$/.test(s.handle)) errors.push(`${name}.handle must be a handle without @`);
    if (s.name !== undefined && (typeof s.name !== "string" || !s.name.trim())) errors.push(`${name}.name must be the channel's name in Buffer, or left out`);
    if (s.id !== null && !/^[0-9a-f]{24}$/.test(String(s.id))) errors.push(`${name}.id must be null or a Buffer channel id`);
  }
  const max = c?.tiktok?.maxImages;
  if (!Number.isInteger(max) || max! < 2 || max! > 35) errors.push("tiktok.maxImages must be 2-35 (Buffer's limit is 35)");
  if (!/^\d+$/.test(String(c?.youtube?.categoryId))) errors.push("youtube.categoryId must be a YouTube category id");
  const per = c?.youtube?.maxPerUkDay;
  if (!Number.isInteger(per) || per! < 1 || per! > 3) errors.push("youtube.maxPerUkDay must be 1-3 (a safety net: the reels need at most 2 a day)");
  if (errors.length) throw new Error(`config/channels.json: ${errors.join("; ")}`);
  return { tiktok: c!.tiktok!, youtube: c!.youtube! };
}

export const CHANNELS: ChannelsConfig = parseChannelsConfig(channelsJson);
