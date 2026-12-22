/**
 * Finds the TikTok or YouTube channel in Buffer by service + exact handle, in the organisation that
 * has the Instagram channel. Buffer shows YouTube by its name without a handle, so a configured
 * `name` is the fallback when no channel has the handle. Anything but exactly one match is an error.
 */
import type { BufferClient } from "@/lib/social/buffer";
import type { ChannelName, ChannelSettings } from "./config";

export interface FoundChannel {
  id: string;
  name: string;
  service: string;
  displayName: string | null;
  externalLink: string | null;
  isDisconnected: boolean | null;
  isLocked: boolean | null;
  isQueuePaused: boolean | null;
  organizationId: string;
}

const norm = (s: string) => s.trim().replace(/^@/, "").toLowerCase();

/** The handle in a profile URL: https://www.tiktok.com/@gitrepos.si -> gitrepos.si */
function linkHandle(url: string | null): string {
  try {
    return norm(decodeURIComponent(new URL(url ?? "").pathname.split("/").filter(Boolean).pop() ?? ""));
  } catch {
    return "";
  }
}

export const matchesHandle = (c: Pick<FoundChannel, "name" | "displayName" | "externalLink">, handle: string) =>
  [norm(c.name), norm(c.displayName ?? ""), linkHandle(c.externalLink)].includes(norm(handle));

/** Exact name or display name, ignoring case. */
const matchesName = (c: Pick<FoundChannel, "name" | "displayName">, name: string) => [norm(c.name), norm(c.displayName ?? "")].includes(norm(name));

/** All channels of the organisation that has the Instagram channel. */
export async function organisationChannels(client: Pick<BufferClient, "gql">, instagramId: string): Promise<FoundChannel[]> {
  const acc = await client.gql<{ account: { organizations: { id: string }[] } }>("query { account { organizations { id } } }");
  for (const org of acc.account.organizations) {
    const r = await client.gql<{ channels: Omit<FoundChannel, "organizationId">[] }>(
      "query($input: ChannelsInput!) { channels(input: $input) { id name service displayName externalLink isDisconnected isLocked isQueuePaused } }",
      { input: { organizationId: org.id } },
    );
    if (r.channels.some((c) => c.id === instagramId)) return r.channels.map((c) => ({ ...c, organizationId: org.id }));
  }
  throw new Error(`the Instagram channel ${instagramId} is in no Buffer organisation, so there is nowhere to look for the others`);
}

export function pickChannel(all: readonly FoundChannel[], service: ChannelName, want: Pick<ChannelSettings, "handle" | "name" | "id">): FoundChannel {
  const same = all.filter((c) => c.service === service);
  const byHandle = same.filter((c) => matchesHandle(c, want.handle));
  const hits = !byHandle.length && want.name ? same.filter((c) => matchesName(c, want.name!)) : byHandle;
  if (hits.length !== 1) {
    const seen = same.map((c) => `${c.name}${c.displayName && c.displayName !== c.name ? ` ("${c.displayName}")` : ""}`).join(", ");
    throw new Error(`expected exactly one ${service} channel @${want.handle}${want.name ? ` (or named "${want.name}")` : ""} in Buffer, found ${hits.length} (${service} channels there: ${seen || "none"})`);
  }
  if (want.id && hits[0].id !== want.id) throw new Error(`Buffer's ${service} channel @${want.handle} is ${hits[0].id}, but config/channels.json says ${want.id}`);
  return hits[0];
}

/** Why nothing can be posted to it right now, or null. */
export function channelProblem(c: FoundChannel): string | null {
  if (c.isDisconnected) return `the ${c.service} channel is disconnected in Buffer`;
  if (c.isLocked) return `the ${c.service} channel is locked in Buffer`;
  if (c.isQueuePaused) return `the ${c.service} channel is paused in Buffer`;
  return null;
}
