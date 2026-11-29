import { execFileSync } from "node:child_process";
import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

/**
 * Build id = the code commit, not a random id per build. The hourly data-only rebuilds then keep
 * the same id, so prerendered pages whose data didn't change are byte-identical (same path under
 * cdn-cgi/_next_cache/<id>/, same "b" in the flight data) and wrangler skips uploading them. A new
 * commit still gets a new id, so the router's version-skew detection keeps working.
 */
function buildId(): string {
  const sha =
    process.env.GITHUB_SHA ||
    (() => {
      try {
        return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        return "";
      }
    })();
  // No git metadata (e.g. a tarball build): fall back to Next's random id.
  return /^[0-9a-f]{40}$/.test(sha) ? `g${sha.slice(0, 12)}` : "";
}

// Cache Components / Partial Prefetching are intentionally OFF:
// OpenNext's static-assets incremental cache (our no-card hosting model) only serves
// fully prerendered pages and does not support PPR. Pages are SSG, rebuilt hourly by CI.
const nextConfig: NextConfig = {
  reactStrictMode: true,
  generateBuildId: async () => buildId() || null,
  poweredByHeader: false,
  images: {
    // Avatars are served straight from GitHub; no image optimisation worker needed on Free.
    unoptimized: true,
    remotePatterns: [{ protocol: "https", hostname: "avatars.githubusercontent.com" }],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;

// Gives `next dev` access to Cloudflare bindings (D1) via wrangler's local platform proxy.
initOpenNextCloudflareForDev();
