/**
 * One-time YouTube sign-in for the long-form video:  npm run youtube:auth
 *
 * Reads YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET from .env.local, opens Google's consent page in
 * Chrome, receives the answer on 127.0.0.1, checks that the channel is the one in config/channels.json,
 * and saves YOUTUBE_REFRESH_TOKEN to .env.local. Then it copies the three values to the clipboard one
 * after the other, to paste as GitHub Actions secrets. Values are never printed.
 *
 *   npm run youtube:auth -- --copy   only copy the values that are already in .env.local
 *
 * Google shows "Google hasn't verified this app": expected, it is your own private app
 * (Advanced -> Go to ...). Its publishing status must be "In production": in "Testing", Google ends
 * the sign-in after 7 days.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline/promises";
import { CHANNELS } from "@/lib/channels/config";
import { Youtube } from "@/lib/longform/youtube";
import { redact, registerSecret } from "@/lib/reels/redact";

export const SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"];
export const NAMES = ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN"] as const;
const FILE = ".env.local";
const WAIT_MS = 10 * 60_000;

/** The value of a variable in a .env file, without quotes. */
export function envValue(text: string, name: string): string {
  // [ \t], not \s: an empty value must not run on into the next line.
  const m = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*(.*?)[ \\t\\r]*$`, "m").exec(text);
  if (!m) return "";
  const quoted = /^(["'])(.*)\1/.exec(m[1]);
  return quoted ? quoted[2] : m[1].replace(/\s+#.*$/, "").trim();
}

/** The file with one variable set; every other line stays as it is. */
export function withEnvValue(text: string, name: string, value: string): string {
  if (!/^[\x21-\x7e]+$/.test(value) || /["'#]/.test(value)) throw new Error(`${name} has characters that can't be stored in ${FILE}`);
  const line = `${name}=${value}`;
  const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=.*$`, "m");
  if (re.test(text)) return text.replace(re, () => line);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
}

export function consentUrl(o: { clientId: string; redirect: string; state: string; challenge: string }): string {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirect,
    response_type: "code",
    scope: SCOPES.join(" "),
    // A refresh token, also when this app was allowed before.
    access_type: "offline",
    prompt: "consent",
    state: o.state,
    code_challenge: o.challenge,
    code_challenge_method: "S256",
  })}`;
}

/** Starts the loopback server, opens the consent page and waits for the code. */
async function askGoogle(clientId: string, verifier: string): Promise<{ code: string; redirect: string }> {
  const state = randomBytes(24).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return new Promise((resolve, reject) => {
    let redirect = "";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const got = Buffer.from(url.searchParams.get("state") ?? "");
      const same = got.length === state.length && timingSafeEqual(got, Buffer.from(state));
      const answer = (code: number, text: string) => {
        res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
        res.end(`<!doctype html><meta charset="utf-8"><title>GitRepos</title><body style="background:#07070B;color:#FAFAFA;font:18px system-ui;padding:80px">${text}`);
      };
      // The browser also asks for /favicon.ico; anything without our state is ignored.
      if (req.method !== "GET" || url.pathname !== "/" || !same) return answer(404, "Nothing here.");
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      answer(200, code ? "Done. You can close this tab and go back to the terminal." : "Access was not given. Go back to the terminal.");
      clearTimeout(timer);
      server.close();
      if (code) resolve({ code, redirect });
      else reject(new Error(`Google did not give access (${(error ?? "no code").replace(/[^a-z_]/gi, "")})`));
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("no answer from Google within 10 minutes"));
    }, WAIT_MS);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = consentUrl({ clientId, redirect, state, challenge });
      const opened = spawnSync("open", ["-a", "Google Chrome", url], { stdio: "ignore" }).status === 0;
      if (!opened) {
        clearTimeout(timer);
        server.close();
        reject(new Error("Google Chrome could not be opened"));
        return;
      }
      console.log("Chrome shows Google's consent page. Choose the account of the YouTube channel and allow both permissions.");
      console.log('"Google hasn\'t verified this app" is expected: Advanced -> Go to the app.');
    });
  });
}

async function exchange(o: { clientId: string; clientSecret: string; code: string; verifier: string; redirect: string }): Promise<string> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: o.clientId, client_secret: o.clientSecret, code: o.code, code_verifier: o.verifier, grant_type: "authorization_code", redirect_uri: o.redirect }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await res.json().catch(() => ({}))) as { refresh_token?: string; scope?: string; error?: string };
  if (!res.ok) throw new Error(`Google refused the sign-in (HTTP ${res.status} ${String(j.error ?? "").replace(/[^a-z_]/gi, "")}). Is the OAuth client of type "Desktop app"?`);
  const missing = SCOPES.filter((s) => !(j.scope ?? "").split(" ").includes(s));
  if (missing.length) throw new Error(`these permissions were not ticked: ${missing.map((s) => s.split("/").pop()).join(", ")}. Run it again and allow both`);
  if (!j.refresh_token) throw new Error("Google sent no refresh token. Run it again");
  return j.refresh_token;
}

const copy = (value: string) => execFileSync("pbcopy", { input: value, stdio: ["pipe", "ignore", "ignore"] });

async function copyAll(text: string) {
  const missing = NAMES.filter((n) => !envValue(text, n));
  if (missing.length) throw new Error(`${FILE} has no ${missing.join(", ")}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("\nGitHub: repo Settings -> Secrets and variables -> Actions -> New repository secret");
    for (const [i, n] of NAMES.entries()) {
      await rl.question(`\n${i + 1}/3  Press Enter to copy the value of ${n} `);
      copy(envValue(text, n));
      console.log(`     Copied. Name: ${n}   Secret: paste. Then "Add secret".`);
    }
    await rl.question("\nPress Enter when all three are saved; this clears the clipboard ");
  } finally {
    rl.close();
    copy("");
  }
  console.log("Clipboard cleared. Done.");
}

async function main() {
  if (process.platform !== "darwin") throw new Error("this script needs macOS (Chrome, pbcopy)");
  let text = existsSync(FILE) ? readFileSync(FILE, "utf8") : "";
  if (!process.argv.includes("--copy")) {
    const clientId = envValue(text, "YOUTUBE_CLIENT_ID");
    const clientSecret = envValue(text, "YOUTUBE_CLIENT_SECRET");
    if (!clientId || !clientSecret) throw new Error(`put YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET into ${FILE} first`);
    registerSecret(clientSecret, "YOUTUBE_CLIENT_SECRET");
    const verifier = randomBytes(48).toString("base64url");
    const { code, redirect } = await askGoogle(clientId, verifier);
    registerSecret(code, "code");
    const refreshToken = await exchange({ clientId, clientSecret, code, verifier, redirect });
    registerSecret(refreshToken, "YOUTUBE_REFRESH_TOKEN");
    await new Youtube({ keys: { clientId, clientSecret, refreshToken } }).checkChannel(CHANNELS.youtube.handle);
    console.log(`Signed in as @${CHANNELS.youtube.handle}.`);
    // The file may have been edited meanwhile; replaced in one move, readable only by you.
    text = withEnvValue(existsSync(FILE) ? readFileSync(FILE, "utf8") : "", "YOUTUBE_REFRESH_TOKEN", refreshToken);
    writeFileSync(`${FILE}.tmp`, text, { mode: 0o600 });
    chmodSync(`${FILE}.tmp`, 0o600);
    renameSync(`${FILE}.tmp`, FILE);
    console.log(`YOUTUBE_REFRESH_TOKEN is saved in ${FILE}.`);
  }
  await copyAll(text);
}

if (process.argv[1]?.endsWith("youtube-auth.ts")) {
  main().catch((e) => {
    console.error(`\n${redact((e as Error)?.message ?? e)}`);
    process.exit(1);
  });
}
