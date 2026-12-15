/**
 * Secret scrubbing for everything the reels job prints, stores or throws: the Drive folder and
 * log file IDs (the repo and its Actions logs are public), access tokens, the service-account key
 * and the Buffer API key. Register each value as soon as it is known; redact() replaces every
 * registered value (and any Bearer token) with a placeholder.
 */
const secrets = new Map<string, string>();

export function registerSecret(value: string | null | undefined, label = "secret"): void {
  const v = (value ?? "").trim();
  // Very short values would mangle ordinary text; nothing we register is that short.
  if (v.length >= 8) secrets.set(v, label);
}

export function redact(text: unknown): string {
  let s = typeof text === "string" ? text : text instanceof Error ? text.message : String(text);
  // Longest first, so a value containing another is replaced whole.
  for (const [v, label] of [...secrets].sort((a, b) => b[0].length - a[0].length)) s = s.split(v).join(`<${label}>`);
  return s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer <redacted>").replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<private key>");
}

/** For tests. */
export function clearSecrets(): void {
  secrets.clear();
}
