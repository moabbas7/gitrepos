import type { ExtrasMode } from "./store";

export interface RunMode {
  mode: ExtrasMode;
  /** Whether a Buffer client may exist at all in this run. */
  sends: boolean;
}

/** The configured mode, or dry-run when the run was started as one. */
export function extrasMode(configured: ExtrasMode, forcedDryRun: boolean): RunMode {
  const mode = forcedDryRun ? "dry-run" : configured;
  return { mode, sends: mode === "live" };
}
