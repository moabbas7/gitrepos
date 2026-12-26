/**
 * One Gemini call for the video script. The shared geminiText (jobs/lib/summary.ts) stops at 1,024
 * tokens, too few for a chapter with its quotes. Retries when the free tier says to slow down.
 */
import { extractText } from "@/jobs/lib/summary";

export type Ask = (system: string, prompt: string) => Promise<string | null>;

export function geminiAsk(o: { apiKey: string; model: string; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; log?: (m: string) => void }): Ask {
  const f = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (system, prompt) => {
    if (!o.apiKey) throw new Error("GEMINI_API_KEY is not set");
    for (let attempt = 0; attempt < 4; attempt++) {
      let why: string;
      try {
        const res = await f(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(o.model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": o.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 8192, responseMimeType: "application/json" },
          }),
          signal: AbortSignal.timeout(120_000),
        });
        if (res.ok) return extractText(await res.json());
        why = `HTTP ${res.status}`;
        if (res.status !== 429 && res.status < 500) throw new Error(`Gemini refused the request (${why})`);
      } catch (e) {
        if (/refused/.test(String((e as Error).message))) throw e;
        why = String((e as Error)?.message ?? e);
      }
      o.log?.(`gemini: ${why}, try ${attempt + 1}`);
      await sleep(20_000 * (attempt + 1));
    }
    return null;
  };
}
