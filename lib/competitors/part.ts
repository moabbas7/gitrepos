/** What the learning step takes from the competitors step: the day's text, if switched on. */
import type { Db } from "@/lib/db/types";
import { NOT_READ } from "./brief";
import { competitorsConfig } from "./config";
import { loadBrief } from "./store";

export async function briefPart(db: Db, day: string): Promise<string | null> {
  if (competitorsConfig().competitors === "off") return null;
  return (await loadBrief(db, day).catch(() => null)) ?? NOT_READ;
}
