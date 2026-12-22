/** config/story.json, validated. Only Mir edits it; no code writes it. */
import storyJson from "@/config/story.json";
import type { ExtrasMode } from "@/lib/extras/store";

export interface StoryConfig {
  mode: ExtrasMode;
  /** UK local HH:MM */
  time: string;
}

export function parseStoryConfig(raw: unknown): StoryConfig {
  const c = raw as Partial<StoryConfig>;
  const errors: string[] = [];
  if (c?.mode !== "dry-run" && c?.mode !== "live") errors.push(`mode must be "dry-run" or "live" (got ${JSON.stringify(c?.mode)})`);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c?.time ?? "")) errors.push("time must be HH:MM");
  if (errors.length) throw new Error(`config/story.json: ${errors.join("; ")}`);
  return { mode: c.mode!, time: c.time! };
}

export const STORY: StoryConfig = parseStoryConfig(storyJson);
