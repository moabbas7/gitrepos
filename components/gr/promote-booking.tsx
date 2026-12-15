"use client";

import { ArrowUpRight, Check, Loader2 } from "lucide-react";
import { useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import {
  bookingMessage,
  checkRepo,
  checkSponsorUrl,
  hiddenLoader,
  INSTAGRAM_DM_URL,
  PACKAGES,
  packageById,
  PAYMENT_NOTE,
  type CheckResult,
  type PackageId,
} from "@/lib/promote/booking";
import { checkoutUrl, hasWas } from "@/lib/promote/currency";
import { useCurrency } from "@/lib/promote/use-currency";
import { cn } from "@/lib/utils";
import { InstagramIcon } from "./brand-icons";
import { Button } from "./button";
import { CopyButton } from "./copy-button";
import { Price } from "./price";

const subscribeHash = (cb: () => void) => {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
};

type State = { kind: "idle" } | { kind: "checking" } | { kind: "done"; result: CheckResult; pkg: PackageId };

/**
 * Booking without a backend: pick a package, paste a link, check it in the browser (GitHub's
 * public API + the build's /hidden.json), then copy a short DM and open our Instagram inbox.
 */
export function PromoteBooking() {
  const [chosen, setChosen] = useState<PackageId | null>(null);
  // Links like /promote#sponsor (the sidebar's "Your project here" card) or /promote#banner (the
  // top banner's "Become the sponsor") preselect that package.
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash.slice(1), () => "");
  const pkg: PackageId = chosen ?? (PACKAGES.some((p) => p.id === hash) ? (hash as PackageId) : "reel");
  const [url, setUrl] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const run = useRef(0);
  const loadHidden = useMemo(() => hiddenLoader((u, i) => fetch(u, i)), []);
  const inputId = useId();
  const resultId = useId();
  const selected = packageById(pkg);
  const currency = useCurrency();

  const choose = (id: PackageId) => {
    run.current++;
    setChosen(id);
    setState({ kind: "idle" });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const mine = ++run.current;
    setState({ kind: "checking" });
    const result =
      selected.needs === "repo" ? await checkRepo(url, { fetch: (u, i) => fetch(u, i), loadHidden }) : await checkSponsorUrl(url, { loadHidden });
    if (mine === run.current) setState({ kind: "done", result, pkg });
  };

  const done = state.kind === "done" ? state : null;
  const message = done?.result.ok ? bookingMessage(done.pkg, done.result.url, done.result.verified, currency) : null;

  return (
    <form onSubmit={submit} className="space-y-10" noValidate>
      <fieldset className="space-y-4">
        <legend className="gr-eyebrow mb-4">1 · Pick a package</legend>
        <div className="grid gap-3 md:grid-cols-2">
          {PACKAGES.map((p) => {
            const on = p.id === pkg;
            return (
              <label
                key={p.id}
                id={p.id}
                className={cn(
                  "gr-glass relative flex scroll-mt-24 cursor-pointer flex-col gap-4 rounded-2xl p-5 transition-colors hover:border-fg/16 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-g1",
                  on && "bg-fg/6",
                )}
              >
                {on && <span aria-hidden className="gr-ring rounded-2xl" style={{ inset: -1, padding: 1 }} />}
                <input type="radio" name="package" value={p.id} checked={on} onChange={() => choose(p.id)} className="sr-only" />
                <span className="flex items-start justify-between gap-3">
                  <span className="font-heading text-[18px] font-semibold tracking-[-0.015em] text-fg">{p.name}</span>
                  {p.recommended ? (
                    <span className="inline-flex h-[22px] shrink-0 items-center rounded-full px-2.5 font-mono text-[11px] font-medium tracking-[0.04em] text-fg uppercase [background:var(--gr-grad-veiled)]">
                      Recommended
                    </span>
                  ) : (
                    <span
                      aria-hidden
                      className={cn("mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border", on ? "border-fg" : "border-fg/28")}
                    >
                      {on && <span className="size-2 rounded-full bg-fg" />}
                    </span>
                  )}
                </span>
                <span className="flex items-baseline gap-2">
                  <Price pkg={p.id} className="gr-num text-[32px] leading-none font-medium tracking-[-0.02em] text-fg" />
                  {hasWas(p.id) && (
                    // line-through on the grid itself: <s> doesn't carry into inline-grid boxes.
                    <s className="text-fg/50">
                      <Price pkg={p.id} field="was" className="gr-num text-[15px] line-through" />
                    </s>
                  )}
                  <span className="font-mono text-[12px] whitespace-nowrap text-fg/50">· {p.per}</span>
                </span>
                <span className="text-sm leading-relaxed text-fg/64">{p.summary}</span>
                <ul className="space-y-1.5 text-sm text-fg/64">
                  {p.includes.map((i) => (
                    <li key={i} className="flex gap-2">
                      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-fg/50" />
                      {i}
                    </li>
                  ))}
                </ul>
              </label>
            );
          })}
        </div>
      </fieldset>

      <div className="max-w-2xl space-y-3">
        <label htmlFor={inputId} className="gr-eyebrow block">
          2 · {selected.needs === "repo" ? "Paste your GitHub repo link" : "Paste the link for your sponsor card"}
        </label>
        <div className="flex flex-col gap-3 sm:flex-row">
          <input
            id={inputId}
            type="text"
            inputMode="url"
            autoComplete="url"
            spellCheck={false}
            required
            value={url}
            onChange={(e) => {
              run.current++;
              setUrl(e.target.value);
              setState({ kind: "idle" });
            }}
            placeholder={selected.needs === "repo" ? "https://github.com/owner/repo" : "https://your-product.com"}
            aria-describedby={resultId}
            className="h-12 w-full min-w-0 shrink-0 rounded-full sm:w-auto sm:flex-1 sm:shrink border border-fg/16 bg-fg/3 px-5 font-mono text-[15px] text-fg outline-none placeholder:text-fg/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-g1"
          />
          <Button type="submit" size="lg" disabled={state.kind === "checking" || !url.trim()}>
            {state.kind === "checking" ? <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" /> : null}
            {state.kind === "checking" ? "Checking…" : selected.needs === "repo" ? "Check repo" : "Check link"}
          </Button>
        </div>
        <p className="text-[13px] text-fg/50">
          {selected.needs === "repo"
            ? "Public GitHub repositories only. We check it right here in your browser; nothing is sent to us."
            : "Any https link: your product, docs or repository. Checked in your browser; nothing is sent to us."}
        </p>
      </div>

      <div id={resultId} aria-live="polite" className="max-w-2xl">
        {done && !done.result.ok && (
          <div className="gr-glass rounded-2xl p-5">
            <p className="text-[15px] leading-relaxed text-fg">{done.result.reason}</p>
          </div>
        )}
        {done?.result.ok && message && (
          <div className="space-y-4">
            <p className="gr-eyebrow">3 · Book by DM</p>
            {done.result.verified ? (
              <p className="flex items-center gap-2 text-[15px] text-fg">
                <Check aria-hidden className="size-4 text-g1" />
                {packageById(done.pkg).needs === "repo" ? "Looks good. Your repo is public and eligible." : "Looks good."}
              </p>
            ) : (
              <p className="text-[15px] leading-relaxed text-fg/64">{done.result.note}</p>
            )}
            <pre className="gr-glass overflow-x-auto rounded-2xl p-4 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-all text-fg">{message}</pre>
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild>
                <a href={checkoutUrl(done.pkg, currency)} rel="noopener">
                  Pay <Price pkg={done.pkg} className="gr-num" />
                  <ArrowUpRight aria-hidden />
                </a>
              </Button>
              <CopyButton text={message} label="Copy message" />
              <Button asChild variant="secondary">
                <a href={INSTAGRAM_DM_URL} target="_blank" rel="noopener">
                  <InstagramIcon className="size-4" />
                  Book on Instagram
                  <ArrowUpRight aria-hidden />
                </a>
              </Button>
            </div>
            <p className="text-[13px] leading-relaxed text-fg/50">
              Instagram doesn&apos;t let websites fill in a DM, so copy the message first, then paste it into the chat. {PAYMENT_NOTE}
            </p>
          </div>
        )}
      </div>
    </form>
  );
}
