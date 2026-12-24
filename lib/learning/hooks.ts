/**
 * Hook styles: a fixed list, so what is learned can only ever choose between these. Pure.
 */
export const HOOK_STYLES = ["list", "saving", "benefit", "curiosity", "other"] as const;
export type HookStyle = (typeof HOOK_STYLES)[number];

export const HOOK_STYLE_LABEL: Record<HookStyle, string> = {
  list: "plain number lists",
  saving: "free or money-saving",
  benefit: "what you get or can do",
  curiosity: "little-known or insider picks",
  other: "other styles",
};

/** The only sentences a learned style can add to the copy prompt. */
export const HOOK_STYLE_HINT: Record<HookStyle, string | null> = {
  list: "If it fits these repos honestly, prefer a plain list headline that starts with the number.",
  saving: "If it fits these repos honestly, prefer a headline about them being free or replacing something paid.",
  benefit: "If it fits these repos honestly, prefer a headline about what the reader can do with them.",
  curiosity: "If it fits these repos honestly, prefer a headline about them being little known.",
  other: null,
};

export const isHookStyle = (s: unknown): s is HookStyle => (HOOK_STYLES as readonly unknown[]).includes(s);

export function hookStyle(hook: string): HookStyle {
  const t = hook.replace(/\[\[|\]\]/g, "").trim();
  if (/\bfree\b|stop paying|you pay for|alternatives? to|subscription|expensive|\bpaid\b/i.test(t)) return "saving";
  if (/almost nobody|nobody|won't find|hidden|underrated|you missed|shouldn't miss|should know|deserve|actually use|secret/i.test(t)) return "curiosity";
  if (/^(learn|build|make|get|do|run|take|keep|start|upgrade|automate|never|turn|write|ship|create)\b|\b(faster|better|level up|for you|professional|your next|protect)\b/i.test(t)) return "benefit";
  if (/^\d+\b/.test(t)) return "list";
  return "other";
}

/** The theme's template hook in this style, stepping through them by round; null if it has none. */
export function styledHook(hooks: readonly string[], style: HookStyle | null | undefined, round: number): string | null {
  const fit = style ? hooks.filter((h) => hookStyle(h) === style) : [];
  return fit.length ? fit[round % fit.length] : null;
}
