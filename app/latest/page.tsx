import { existsSync } from "node:fs";
import { join } from "node:path";
import { ArrowUpRight } from "lucide-react";
import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { RepoName } from "@/components/gr/chips";
import { Container } from "@/components/gr/container";
import { EmptyState } from "@/components/gr/empty-state";
import { PageHero } from "@/components/gr/page-hero";
import { STATIC_COPY } from "@/lib/site-data/copy";
import { LATEST_DAYS, latestThumbPath, latestWhen, type LatestPost } from "@/lib/site-data/latest";
import { getSite } from "@/lib/site-data/load";
import { pageMetadata, pageOgPath } from "@/lib/site-data/seo";

export const dynamic = "force-static";

const copy = STATIC_COPY.latest;
// The link-in-bio page for our Instagram posts: useful to followers, thin for search.
export const metadata: Metadata = pageMetadata({ title: copy.title, description: copy.description, path: "/latest", og: pageOgPath(copy.ogKey), noindex: true });

/** Local thumbnail (emitted by build:static) when there is one, else the remote cover slide. */
function coverSrc(p: LatestPost): string | null {
  const local = latestThumbPath(p.id);
  return existsSync(join(process.cwd(), "public", local)) ? local : p.coverUrl;
}

function Post({ post, eager }: { post: LatestPost; eager: boolean }) {
  const cover = coverSrc(post);
  return (
    <article className="gr-glass flex gap-4 rounded-2xl p-4 sm:gap-5 sm:p-5">
      {cover && (
        <Image
          src={cover}
          alt={`${post.kind === "reel" ? "Reel cover" : post.kind === "video" ? "Video cover" : "Cover slide"}: ${post.title}`}
          width={96}
          height={120}
          unoptimized
          loading={eager ? "eager" : "lazy"}
          className="h-[120px] w-24 shrink-0 rounded-lg border border-fg/8 bg-fg/6 object-cover"
        />
      )}
      <div className="min-w-0 flex-1">
        <h2 className="text-[19px] leading-snug tracking-[-0.02em]">{post.title}</h2>
        <p className="gr-num mt-1 text-xs text-fg/50">
          <time dateTime={post.slotAt}>{latestWhen(post.slotAt)}</time> UK · {post.kind === "weekly" ? "Weekly top 10" : post.kind === "reel" ? "Reel" : post.kind === "launch" ? "Launch" : post.kind === "video" ? "Video" : "Daily"}
        </p>
        {post.source && (
          <p className="mt-2 text-sm">
            <a
              href={post.source.url}
              target="_blank"
              rel="noopener"
              className="group inline-flex items-center gap-0.5 rounded-sm font-medium text-g1 decoration-g1 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-g1"
            >
              {post.kind === "video" ? "Watch the video on" : post.kind === "reel" ? "Watch the Short on" : "Read the announcement on"} {post.source.label}
              <ArrowUpRight
                className="size-3.5 transition-transform duration-200 ease-gr group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-none"
                aria-hidden
              />
            </a>
          </p>
        )}
        <ol className="mt-3 grid gap-2.5 empty:hidden">
          {post.repos.map((r, i) => {
            const gh = `https://github.com/${r.owner}/${r.name}`;
            return (
              <li key={r.id} className="flex items-start gap-2.5">
                <span className="gr-num w-6 shrink-0 pt-0.5 text-xs text-fg/50">{String(i + 1).padStart(2, "0")}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    {r.onSite ? (
                      <Link href={`/repo/${r.owner}/${r.name}`} prefetch={false} className="hover:underline">
                        <RepoName owner={r.owner} name={r.name} />
                      </Link>
                    ) : (
                      <RepoName owner={r.owner} name={r.name} />
                    )}
                    <a
                      href={gh}
                      target="_blank"
                      rel="noopener"
                      className="group inline-flex items-center gap-0.5 rounded-sm text-xs font-medium text-g1 decoration-g1 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-g1"
                    >
                      GitHub
                      <ArrowUpRight
                        className="size-3 transition-transform duration-200 ease-gr group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-none"
                        aria-hidden
                      />
                      <span className="sr-only"> ({r.owner}/{r.name})</span>
                    </a>
                  </div>
                  {r.line && <p className="mt-0.5 line-clamp-1 text-sm text-fg/64">{r.line}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </article>
  );
}

export default function Page() {
  const posts = getSite().snap.latestPosts ?? [];
  return (
    <>
      <PageHero eyebrow={copy.eyebrow} title={copy.headline} lead={copy.lead} />
      <Container className="grid gap-3">
        {posts.length ? (
          posts.map((p, i) => <Post key={p.id} post={p} eager={i < 3} />)
        ) : (
          <EmptyState eyebrow="No posts yet" title="Our first carousel is on its way.">
            Posts from the last {LATEST_DAYS} days appear here, newest first, before they go out.
          </EmptyState>
        )}
      </Container>
    </>
  );
}
