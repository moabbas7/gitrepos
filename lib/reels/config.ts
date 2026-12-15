/** config/reels.json, validated. Only Mir edits it; no code writes it. */
import type { ReelsMode } from "./journal";
import type { ReelsTimes } from "./time";

export interface ReelsConfig extends ReelsTimes {
  mode: ReelsMode;
  channel: { id: string; service: "instagram" };
  slot: "morning" | "evening";
  /** The one reel Mir approved for the draft test (draft mode only). */
  draftFolder: string | null;
}

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseReelsConfig(raw: unknown): ReelsConfig {
  const c = raw as Partial<ReelsConfig>;
  const errors: string[] = [];
  if (!["dry-run", "draft", "live"].includes(c?.mode as string)) errors.push(`mode must be "dry-run", "draft" or "live" (got ${JSON.stringify(c?.mode)})`);
  if (!c?.channel || typeof c.channel.id !== "string" || !/^[0-9a-f]{24}$/.test(c.channel.id)) errors.push("channel.id must be a Buffer channel id");
  if (c?.channel?.service !== "instagram") errors.push('channel.service must be "instagram"');
  if (c?.slot !== "evening" && c?.slot !== "morning") errors.push('slot must be "morning" or "evening"');
  if (!HM.test(c?.time ?? "")) errors.push("time must be HH:MM");
  if (!HM.test(c?.window?.start ?? "") || !HM.test(c?.window?.cutoff ?? "")) errors.push("window.start and window.cutoff must be HH:MM");
  else if (!(c!.window!.start < c!.window!.cutoff && c!.window!.cutoff < (c!.time ?? ""))) errors.push("window.start < window.cutoff < time is required");
  if (c?.draftFolder !== null && c?.draftFolder !== undefined && !/^gitrepos_insta_\d{3,}$/.test(String(c.draftFolder))) errors.push("draftFolder must be null or gitrepos_insta_NNN");
  if (c?.draftFolder === "gitrepos_insta_000") errors.push("draftFolder can't be the gitrepos_insta_000 test fixture");
  if (errors.length) throw new Error(`config/reels.json: ${errors.join("; ")}`);
  return { mode: c.mode!, channel: { id: c.channel!.id, service: "instagram" }, slot: c.slot!, time: c.time!, window: { start: c.window!.start, cutoff: c.window!.cutoff }, draftFolder: c.draftFolder ?? null };
}
