/** config/learning.json, validated. Only Mir edits it; no code writes it. */
import learningJson from "@/config/learning.json";

export interface LearningConfig {
  learning: "on" | "off";
}

export function parseLearningConfig(raw: unknown): LearningConfig {
  const v = (raw as Partial<LearningConfig> | null)?.learning;
  if (v !== "on" && v !== "off") throw new Error(`config/learning.json: learning must be "on" or "off" (got ${JSON.stringify(v)})`);
  return { learning: v };
}

/** Read on use, so a broken file can never stop a posting job from loading. */
export const learningConfig = () => parseLearningConfig(learningJson);
