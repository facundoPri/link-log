// Isolated environment for real-extension tests: its own ports, D1/R2 state,
// Chromium profiles and a deterministic Jev provider. Never touches your data.
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { headed } from "../../scripts/headed";
import { fontArgs, WRANGLER_OFFLINE } from "../../scripts/qa-offline";

export const ROOT = resolve(import.meta.dir, "../..");
export const OUT = resolve(ROOT, ".cache/browser-test");
export const UI_PORT = Number(process.env.TEST_UI_PORT) || 3010;
export const API_PORT = Number(process.env.TEST_API_PORT) || 8790;
export const SITE_PORT = Number(process.env.TEST_SITE_PORT) || 3099;
/** Another local app that looks like Linklog to nothing but its own marker (bridge checks). */
export const OTHER_APP_PORT = Number(process.env.TEST_OTHER_APP_PORT) || 3098;
export const UI = `http://127.0.0.1:${UI_PORT}`;
export const API = `http://127.0.0.1:${API_PORT}/api`;
export const SITE = `http://127.0.0.1:${SITE_PORT}`;
export const EXTENSION = resolve(OUT, "extension");
// Cloud sandboxes ship Chromium at /opt/pw-browsers; elsewhere, Playwright's own download (as cdp.ts uses).
const EXE = process.env.CHROME_PATH ?? (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : chromium.executablePath());

async function run(cmd: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed:\n${out}\n${err}`);
  return out;
}

/** Page requests the fixture site served, by path: each one is a page load, e.g. a woken tab. */
export const siteHits = new Map<string, number>();

/** Fixture pages. Markers steer the fixture Jev provider (see worker/ai/fixture.ts). */
export function startSite() {
  return Bun.serve({
    port: SITE_PORT,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/img/") && url.pathname !== "/favicon.ico") siteHits.set(url.pathname, (siteHits.get(url.pathname) ?? 0) + 1);
      if (url.pathname.startsWith("/img/"))
        return new Response(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#0f766e"/><text x="24" y="100" font-size="28" fill="#fff" font-family="sans-serif">${url.pathname.slice(5)}</text></svg>`, { headers: { "content-type": "image/svg+xml" } });
      // An app shell that renders its text a while after load, as YouTube does in a background tab.
      if (url.pathname.startsWith("/lazy/"))
        return new Response(
          `<!doctype html><html><head><title>Lazy ${url.pathname}</title></head><body><main id="app"></main><script>
addEventListener("load", () => setTimeout(() => { document.getElementById("app").innerHTML = "<h1>Rendered late</h1><p>" + "This description appears only after the app renders, well after the load event. ".repeat(12) + "LAZY-RENDERED</p>"; }, ${Number(url.searchParams.get("delay") ?? 2500)}));
</script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      // Loads normally once; woken again, it goes to a sign-in page, so Load content can't read it.
      if (url.pathname.startsWith("/moved/") && siteHits.get(url.pathname)! > 1) return Response.redirect(`${url.origin}/signin${url.pathname}`, 302);
      const marker = url.searchParams.get("m") ?? "";
      const title = url.searchParams.get("t") ?? `Fixture ${url.pathname}`;
      const body = `<!doctype html><html><head><title>${title}</title><meta name="description" content="Fixture page ${url.pathname}"><meta property="og:image" content="/img/cover${url.pathname.replaceAll("/", "-")}.svg"><meta property="og:site_name" content="Fixture site"></head>
<body><main><h1>${title}</h1><p>This fixture article talks about ${url.pathname.replaceAll("/", " ")} in enough detail to be read as a normal page by the extension extractor. ${marker}</p>
<p>Second paragraph with more words so the capture is not considered nearly empty. It mentions testing, browsers, tabs and groups.</p>
<h2>Numbers</h2><table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody><tr><td>tabs</td><td>20</td></tr></tbody></table>
<pre><code class="language-ts">const answer = 42;</code></pre>
<form><input name="secret" value="do-not-read-me"><input type="password" value="hunter2"></form>
<a href="https://example.com/related">Related reading</a></main></body></html>`;
      return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
}

/** A local page with the Linklog marker, on a port Linklog never used: the bridge must attach. */
export function startMarkedApp() {
  return Bun.serve({
    port: OTHER_APP_PORT,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(`<!doctype html><html><head><meta name="linklog-app" content="1"><title>Marked</title></head><body>marked</body></html>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  });
}

/** The run's signed-in account (real sign-up + emailed verification through the local Worker). */
let session: { name: string; value: string } | null = null;

export async function startApi() {
  await rm(resolve(OUT, "state"), { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  // No remote bindings (AI, Browser Rendering): nothing paid can run from here.
  const config = {
    name: "linklog-browser-test",
    main: resolve(ROOT, "worker/index.ts"),
    compatibility_date: "2026-09-21",
    compatibility_flags: ["nodejs_compat"],
    assets: { directory: resolve(ROOT, "dist"), binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/api/*"] },
    d1_databases: [{ binding: "DB", database_name: "linklog", database_id: "00000000-0000-0000-0000-000000000001", migrations_dir: resolve(ROOT, "migrations") }],
    r2_buckets: [{ binding: "CONTENT", bucket_name: "linklog-content" }],
    queues: {
      producers: [{ binding: "JOBS", queue: "linklog-jobs" }, { binding: "JEV_JOBS", queue: "linklog-jev" }],
      consumers: [
        { queue: "linklog-jobs", max_batch_size: 10, max_batch_timeout: 1, max_retries: 3, max_concurrency: 10 },
        { queue: "linklog-jev", max_batch_size: 2, max_batch_timeout: 1, max_retries: 3, max_concurrency: 4 },
      ],
    },
    workflows: [{ binding: "PROCESS_LINK", name: "linklog-process-link", class_name: "LinkWorkflow" }],
    // Auth email is simulated locally (files under .wrangler/tmp/email); required by the config check.
    send_email: [{ name: "EMAIL" }],
    vars: { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1", ...(process.env.LINKLOG_BROWSER_ONLY === "plan" && { PLAN_LIMITS: "1" }) },
  };
  await writeFile(resolve(OUT, "wrangler.jsonc"), JSON.stringify(config, null, 2));
  const proc = Bun.spawn(["bun", "scripts/dev.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...WRANGLER_OFFLINE,
      LINKLOG_UI_PORT: String(UI_PORT),
      LINKLOG_API_PORT: String(API_PORT),
      LINKLOG_WRANGLER_CONFIG: resolve(OUT, "wrangler.jsonc"),
      LINKLOG_PERSIST_TO: resolve(OUT, "state"),
      LINKLOG_RECOVERY_MS: "4000",
      LINKLOG_NO_HMR: "1",
    },
    stdout: Bun.file(resolve(OUT, "dev.log")),
    stderr: Bun.file(resolve(OUT, "dev.err.log")),
  });
  for (let i = 0; i < 300; i++) {
    try {
      // The library is private: 401 means the stack is up with a valid auth config.
      if ((await fetch(`${UI}/api/library`)).status === 401) {
        process.env.LINKLOG_MAIL_DIR = resolve(OUT, ".wrangler/tmp/email");
        await signInRunAccount();
        return proc;
      }
    } catch (error) {
      if (error instanceof Error && /Sign-|Verification|email for/.test(error.message)) throw error;
    }
    if (proc.exitCode !== null) throw new Error(`dev exited; see ${OUT}/dev.err.log`);
    await Bun.sleep(200);
  }
  throw new Error("API did not start");
}

const RUN_EMAIL = "browser-test@linklog.test";
/**
 * Signs the run's account in (creating and verifying it the first time) and keeps its session for `api()` and
 * `sessionCookie()`. Call it again after a check signs that account out: the old session is revoked.
 */
export async function signInRunAccount() {
  const { ensureFixture } = await import("../../scripts/seed-dev-users");
  const { cookie } = await ensureFixture(`http://127.0.0.1:${API_PORT}`, UI, {
    label: "Browser test",
    email: RUN_EMAIL,
    password: "browser-test-password",
  });
  const pair = cookie.split("; ").find((c) => c.startsWith("linklog.session_token="))!;
  session = { name: pair.slice(0, pair.indexOf("=")), value: pair.slice(pair.indexOf("=") + 1) };
}

/** The run account's session cookie, for browsers this module doesn't launch. */
export const sessionCookie = () => session;

/** A second real account (sign-up + emailed verification), for account-switch checks. */
export async function createAccount(email: string, password: string) {
  const { ensureFixture } = await import("../../scripts/seed-dev-users");
  return ensureFixture(`http://127.0.0.1:${API_PORT}`, UI, { label: email, email, password });
}

export async function buildAll() {
  await run(["bun", "scripts/build.ts"]);
  // No LINKLOG_ORIGINS: the bridge must find Linklog on this non-default port by itself.
  await run(["bun", "apps/extension/scripts/build.ts"], {
    LINKLOG_UI_PORT: String(UI_PORT),
    LINKLOG_EXTENSION_OUT: EXTENSION,
    // Test-only: content access for fixture hosts is granted at install.
    LINKLOG_EXTRA_HOSTS: `http://127.0.0.1:${SITE_PORT}/*,https://github.com/*`,
  });
}

/** `consent: false` leaves the extension as a fresh install: nothing accepted on its Connect page. */
export async function launch(name: string, extension = true, consent = true): Promise<{ context: BrowserContext; sw: Worker | null; version: string }> {
  const dir = resolve(OUT, `profile-${name}`);
  await rm(dir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(dir, {
    executablePath: EXE,
    headless: !headed(process.env.HEADED),
    viewport: { width: 1280, height: 820 },
    args: [...(await fontArgs()), ...(extension ? [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`] : [])],
  });
  if (session)
    await context.addCookies([{ ...session, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax", secure: false, expires: -1 }]);
  let sw: Worker | null = null;
  if (extension) {
    sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 15000 }));
    // The user's accept on the Connect page (FAC-305); the background starts when it sees the key.
    if (consent) await sw.evaluate(() => chrome.storage.local.set({ consent: true }));
  }
  const version = context.browser()?.version() ?? (await run([EXE, "--version"])).trim();
  return { context, sw, version };
}

/** The run account's fixture Jev calls, optionally of one batch, read from D1: no API answers with single calls (ADR 0006). */
export function jevCalls(batchId?: string) {
  const [path] = [...new Bun.Glob("**/d1/miniflare-D1DatabaseObject/*.sqlite").scanSync({ cwd: resolve(OUT, "state"), absolute: true })].filter((f) => !f.endsWith("/metadata.sqlite"));
  if (!path) throw new Error(`no D1 database under ${OUT}/state`);
  const db = new Database(path);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const row = db
      .query(`SELECT count(*) n FROM usage_events u JOIN "user" o ON o.id=u.user_id WHERE o.email=?1 AND u.provider='fixture' AND u.service='jev' AND (?2 IS NULL OR u.batch_id=?2)`)
      .get(RUN_EMAIL, batchId ?? null) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(API + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(session ? { Cookie: `${session.name}=${session.value}` } : {}),
      ...(method !== "GET" ? { Origin: UI } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await r.json()) as T;
}

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeout = 30000): Promise<T> {
  const start = Date.now();
  let last: unknown;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await Bun.sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ""}`);
}
