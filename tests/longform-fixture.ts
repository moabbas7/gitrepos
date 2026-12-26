/** A small invented script with timings, shared by the long-form tests. */
import { LONGFORM } from "@/lib/longform/config";
import type { Ask } from "@/lib/longform/gemini";
import { TOOLS, type Price } from "@/lib/longform/prices";
import { writeScript, type RepoFacts, type Script } from "@/lib/longform/script";
import type { Timings } from "@/lib/longform/timeline";
import { VARIANTS } from "@/lib/longform/topics";

export const AT = new Date("2027-01-02T10:05:00Z"); // Saturday
export const SUNDAY = "2027-01-03";

const planOf = (tool: string) => TOOLS.find((t) => t.name === tool)?.plan ?? "Pro";
export const price = (tool: string, usdMonth: number, over: Partial<Price> = {}): Price => ({
  tool,
  plan: planOf(tool),
  usdMonth,
  billed: "monthly",
  startsAt: false,
  url: `https://${tool.toLowerCase()}.example/pricing`,
  quote: `${planOf(tool)} $${usdMonth} per month`,
  fetchedAt: AT.toISOString(),
  ...over,
});

const WORDS = ["notes", "tasks", "files", "photos", "logs", "charts", "forms", "pages", "tables", "boards", "drafts", "feeds", "queues", "alerts", "labels", "themes"];
/** README sentences that each state one checkable fact. */
const sentences = (name: string) => WORDS.map((w, i) => `${name} lets every small team keep all of its ${w} together in ${i + 2} shared folders on their own server without a separate account`);

export const facts = (i: number, over: Partial<RepoFacts> = {}): RepoFacts => ({
  id: i,
  owner: `owner${i}`,
  name: `tool-${i}`,
  description: `A tidy workspace number ${i} for small teams`,
  language: "TypeScript",
  licence: "MIT",
  topics: ["workspace"],
  avatarUrl: null,
  stars: 12_345,
  gained: 678,
  readme: `${sentences(`tool-${i}`).join(". ")}.`,
  command: i % 2 ? `npx tool-${i} init` : null,
  replaces: null,
  price: null,
  ...over,
});

/** Answers like Gemini: new wording, each line with a word-for-word quote. `each` lines per part. */
export const fakeAsk = (each = 2): Ask => {
  const used = new Map<string, number>();
  return async (_system, prompt) => {
    const name = /Repository: \S+?\/(\S+)/.exec(prompt)![1];
    const all = sentences(name);
    const next = () => {
      const n = used.get(name) ?? 0;
      used.set(name, n + 1);
      const i = n % all.length;
      return { text: `A small team can put its ${WORDS[i]} in ${i + 2} shared folders, and all of it stays on a server they run themselves.`, quote: all[i] };
    };
    const part = () => Array.from({ length: each }, next);
    const quote = `A tidy workspace number ${name.split("-")[1]} for small teams`;
    return JSON.stringify({ short: { text: "A shared workspace for small teams", quote }, problem: { text: "Small teams lose track of where everything is.", quote }, what: part(), who: part(), how: part() });
  };
};

export const variant = (id: string) => VARIANTS.find((v) => v.id === id)!;

export const makeScript = (id = "best-self-hosted", repos = Array.from({ length: 7 }, (_, i) => facts(i + 1)), each = 2): Promise<Script> =>
  writeScript({ variant: variant(id), repos, sunday: SUNDAY, now: AT }, LONGFORM, fakeAsk(each));

/** `sec` per line, no gaps. */
export const evenTimings = (n: number, sec: number): Timings => ({ total: n * sec, speed: 1, lines: Array.from({ length: n }, (_, i) => ({ start: i * sec, end: (i + 1) * sec - 0.1 })) });
