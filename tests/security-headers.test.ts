// FAC-178: protective response headers of the web app (dist/_headers) and the API, and what the app needs them to allow.
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resetClock, setup } from "./worker-harness";
import worker from "../worker/index";

afterEach(resetClock);

const file = readFileSync("src/_headers", "utf8");
const rules = file.split("\n").filter((line) => line.trim() && !line.startsWith("#"));
const headers = new Headers(rules.slice(1).map((line) => [line.slice(0, line.indexOf(":")).trim(), line.slice(line.indexOf(":") + 1).trim()] as [string, string]));
const policy = Object.fromEntries(headers.get("content-security-policy")!.split(";").map((d) => d.trim().split(" ")).map(([name, ...sources]) => [name!, sources]));

test("one rule covers every static file, within Cloudflare's limits", () => {
  expect(rules[0]).toBe("/*");
  expect(rules.slice(1).every((line) => /^ {2}[A-Za-z-]+: \S/.test(line))).toBe(true);
  expect(Math.max(...file.split("\n").map((line) => line.length))).toBeLessThanOrEqual(2000);
});

test("only our own scripts run, and no page can frame the app", () => {
  expect(policy["script-src"]).toEqual(["'self'"]);
  for (const name of ["object-src", "base-uri", "frame-ancestors"]) expect(policy[name]).toEqual(["'none'"]);
  expect(headers.get("x-frame-options")).toBe("DENY");
  expect(headers.get("x-content-type-options")).toBe("nosniff");
});

test("the app's own integrations stay allowed", () => {
  const sources = (path: string) => readFileSync(path, "utf8");
  // Each origin is read from the code that uses it, so moving one fails here and not in production.
  expect(policy["frame-src"]).toEqual([new URL(/<iframe[^>]*src=\{`(https:[^$`]+)/.exec(sources("src/components/Inspector.tsx"))![1]!).origin]);
  expect(policy["style-src"]).toContain(new URL(/@import url\("(https:[^"]+)"\)/.exec(sources("src/index.css"))![1]!).origin);
  expect(policy["connect-src"]).toEqual(["'self'", new URL(/https:\/\/api\.github\.com[^`"]*/.exec(sources("src/browser/extensionVersion.ts"))![0]).origin]);
  // Previews and favicons keep the address of the site they come from; a tab's favicon can be a data: URL.
  for (const source of ["https:", "http:", "data:"]) expect(policy["img-src"]).toContain(source);
  // YouTube's player needs the page's origin as referrer.
  expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
});

test("nothing here outlives a rollback: no Strict-Transport-Security", () => {
  expect(headers.has("strict-transport-security")).toBe(false);
});

test("every API answer has its headers, whoever answers it, and keeps its own", async () => {
  const s = await setup();
  const answered: Response[] = [];
  const fetch = worker.fetch;
  const spy = spyOn(worker, "fetch").mockImplementation((async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    answered.push(response);
    return response;
  }) as typeof fetch);
  const signedOut = (path: string) => worker.fetch(new Request(`http://localhost/api${path}`), s.env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
  try {
    await s.api("/library"); // data
    await s.api("/links", "POST", { url: "nope" }); // a refused write
    await s.api("/nothing"); // no such route
    await signedOut("/library"); // no session
    await signedOut("/v1/links"); // no API key
    await signedOut("/auth/get-session"); // Better Auth's own answer
  } finally {
    spy.mockRestore();
  }
  expect(answered.map((r) => r.status)).toEqual([200, 400, 404, 401, 401, 200]);
  for (const { headers: h } of answered)
    expect([h.get("x-content-type-options"), h.get("x-frame-options"), h.get("content-security-policy"), h.get("referrer-policy"), h.has("strict-transport-security")])
      .toEqual(["nosniff", "DENY", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'", "strict-origin-when-cross-origin", false]);
  expect(answered[0]!.headers.get("etag")).toBeTruthy();
  expect(answered[0]!.headers.get("cache-control")).toBe("private, no-cache");
});
