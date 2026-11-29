"use client";

import { ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";
import { GitHubIcon } from "./brand-icons";

/** On a 404 under /repo/<owner>/<name>, points to the repository on GitHub (pages retired from the build). */
export function parseRepoPath(pathname: string): { owner: string; name: string } | null {
  const m = pathname.match(/^\/repo\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/);
  return m ? { owner: decodeURIComponent(m[1]), name: decodeURIComponent(m[2]) } : null;
}

/** Same as hiddenHash() in lib/site-data/hidden.ts: 16 hex chars of SHA-256(lower-cased full name). */
async function hashName(fullName: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fullName.toLowerCase()));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

type State = { kind: "none" } | { kind: "retired"; owner: string; name: string } | { kind: "removed" };

export function RetiredRepo() {
  const [state, setState] = useState<State>({ kind: "none" });
  useEffect(() => {
    // Reads the URL after hydration (the 404 page is prerendered once for every path). Hidden
    // (spam / malware) repos are never linked: the link only appears once /hidden.json says the
    // repo isn't on it, and not at all if that check fails.
    const repo = parseRepoPath(window.location.pathname);
    if (!repo) return;
    let live = true;
    Promise.all([fetch("/hidden.json").then((r) => (r.ok ? (r.json() as Promise<{ h?: string[] }>) : Promise.reject())), hashName(`${repo.owner}/${repo.name}`)])
      .then(([list, h]) => live && setState((list.h ?? []).includes(h) ? { kind: "removed" } : { kind: "retired", ...repo }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  if (state.kind === "removed") {
    return (
      <div className="min-h-[136px]">
        <div className="gr-glass rounded-2xl p-5">
          <p className="text-[15px] leading-relaxed text-fg/64">This repository was removed from GitRepos.</p>
        </div>
      </div>
    );
  }
  const repo = state.kind === "retired" ? state : null;
  return (
    <div className="min-h-[136px]">
      {repo && (
        <div className="gr-glass space-y-3 rounded-2xl p-5">
          <p className="text-[15px] leading-relaxed text-fg/64">
            We no longer keep a page for <span className="font-mono text-fg">{`${repo.owner}/${repo.name}`}</span>. Older pages are retired when
            they stop trending. The repository itself is on GitHub:
          </p>
          <a
            href={`https://github.com/${repo.owner}/${repo.name}`}
            rel="nofollow noopener"
            className="inline-flex h-10 items-center gap-2 rounded-full border border-fg/10 px-4 font-mono text-[13px] text-fg transition-colors hover:border-fg/16 hover:bg-fg/6"
          >
            <GitHubIcon className="size-4" />
            github.com/{repo.owner}/{repo.name}
            <ArrowUpRight aria-hidden className="size-4" />
          </a>
        </div>
      )}
    </div>
  );
}
