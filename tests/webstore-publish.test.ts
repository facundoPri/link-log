import { describe, expect, test } from "bun:test";
import { FAKE_TOKEN, type FakeStoreOptions, fakeWebStore, zipFor } from "../scripts/lib/fake-webstore";
import { accessToken, latestRelease, readConfig, submitToStore } from "../scripts/webstore-publish";

const KEY = JSON.stringify({ client_email: "ci@example.iam.gserviceaccount.com", private_key: "PRIVATE-KEY-MATERIAL" });
const full = { CWS_SERVICE_ACCOUNT_KEY: KEY, CWS_PUBLISHER_ID: "pub-1", CWS_ITEM_ID: "item-1" };

describe("readConfig: the store secrets are optional", () => {
  test("no store secrets means skip, not failure", () => {
    expect(readConfig({})).toEqual({ configured: false });
  });

  test("GitHub passes a secret that was never created as an empty string: that is also missing", () => {
    expect(readConfig({ CWS_SERVICE_ACCOUNT_KEY: "", CWS_PUBLISHER_ID: " ", CWS_ITEM_ID: "" })).toEqual({ configured: false });
  });

  test("all three secrets give the config", () => {
    expect(readConfig(full)).toEqual({
      configured: true,
      config: { serviceAccountKey: KEY, publisherId: "pub-1", itemId: "item-1" },
    });
  });

  test("a partial set is a misconfiguration: it fails, naming the missing secrets and no values", () => {
    const attempt = () => readConfig({ CWS_SERVICE_ACCOUNT_KEY: KEY, CWS_PUBLISHER_ID: "pub-1" });
    expect(attempt).toThrow("CWS_ITEM_ID");
    expect(attempt).not.toThrow("pub-1");
    expect(attempt).not.toThrow("PRIVATE-KEY-MATERIAL");
  });
});

describe("the script without store secrets (the job in a repository that has none)", () => {
  const run = (args: string[]) =>
    Bun.spawnSync(["bun", "scripts/webstore-publish.ts", ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });

  test("--check exits 0 and says it is skipping", () => {
    const result = run(["--check"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("skipping");
  });

  test("--check records configured=false for the workflow's later steps", async () => {
    const out = `${import.meta.dir}/.github-output-${process.pid}`;
    try {
      const result = Bun.spawnSync(["bun", "scripts/webstore-publish.ts", "--check"], { env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out } });
      expect(result.exitCode).toBe(0);
      expect(await Bun.file(out).text()).toBe("configured=false\n");
    } finally {
      await Bun.file(out).delete().catch(() => {});
    }
  });

  test("a partial set fails the run with an error annotation and no values", () => {
    const result = Bun.spawnSync(["bun", "scripts/webstore-publish.ts", "--check"], { env: { PATH: process.env.PATH ?? "", CWS_ITEM_ID: "secret-item-id" } });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("::error");
    expect(result.stderr.toString()).toContain("CWS_SERVICE_ACCOUNT_KEY");
    expect(result.stderr.toString() + result.stdout.toString()).not.toContain("secret-item-id");
  });

  test("publishing without secrets exits 0 without touching the network or needing a ZIP", () => {
    const result = run(["no-such-file.zip"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("skipping");
  });
});

// ---- the store flow, against the in-memory fake store ----

const PUBLISHER = "pub-1";
const ITEM = "item-1";

async function serviceAccountKey(): Promise<{ json: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  return { json: JSON.stringify({ client_email: "ci@example.iam.gserviceaccount.com", private_key: privateKey }), privateKey };
}

async function setup(options: FakeStoreOptions = {}) {
  const key = await serviceAccountKey();
  const store = fakeWebStore(PUBLISHER, ITEM, options);
  const logs: string[] = [];
  const run = (version: string, extra: Partial<Parameters<typeof submitToStore>[0]> = {}) =>
    submitToStore({
      fetch: store.fetch,
      config: { serviceAccountKey: key.json, publisherId: PUBLISHER, itemId: ITEM },
      version,
      zip: zipFor(version),
      log: (line) => logs.push(line),
      sleep: async () => {},
      ...extra,
    });
  const endpoint = (suffix: string) => store.calls.filter((c) => c.url.endsWith(suffix)).length;
  return { key, store, logs, run, uploads: () => endpoint(":upload"), publishes: () => endpoint(":publish") };
}

describe("submitToStore: upload, then publish", () => {
  test("a new version is uploaded, then published for review, in that order", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" } });
    expect(await s.run("0.3.5")).toBe("submitted");
    const order = s.store.calls.map((c) => c.url.split(/[/:]/).pop());
    expect(order.indexOf("upload")).toBeLessThan(order.indexOf("publish"));
    expect(s.store.store.submitted).toEqual({ state: "PENDING_REVIEW", crxVersion: "0.3.5", publishType: "DEFAULT_PUBLISH" });
    expect(s.logs.join("\n")).toContain("0.3.5");
  });

  test("an upload the store answers IN_PROGRESS is polled until it finishes, then published", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" }, asyncUploadPolls: 3 });
    expect(await s.run("0.3.5")).toBe("submitted");
    expect(s.publishes()).toBe(1);
  });
});

describe("submitToStore: what happens when the review approves the version", () => {
  test("staged: the store holds it until someone publishes it in the dashboard", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" } });
    expect(await s.run("0.3.5", { staged: true })).toBe("submitted");
    expect(s.store.store.submitted?.publishType).toBe("STAGED_PUBLISH");
  });

  test("an approved version nobody published yet blocks the next one: publishing now would put it live", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" }, submitted: { state: "STAGED", crxVersion: "0.3.5" } });
    for (const staged of [true, false]) expect(await s.run("0.3.6", { staged })).toBe("approved-not-published");
    expect(s.uploads() + s.publishes()).toBe(0);
    expect(s.store.store.published?.crxVersion).toBe("0.3.4");
  });

  test("a version whose submission was cancelled is not sent again", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" }, submitted: { state: "CANCELLED", crxVersion: "0.3.5" } });
    expect(await s.run("0.3.5")).toBe("submission-cancelled");
    expect(s.uploads() + s.publishes()).toBe(0);
    expect(await s.run("0.3.6")).toBe("submitted");
  });
});

describe("latestRelease: the newest stable extension-v* release", () => {
  const listed = (tagName: string, flags = {}) => ({ tagName, isDraft: false, isPrerelease: false, ...flags });

  test("is the highest version, not the first or the last in the list", () => {
    expect(latestRelease(["extension-v0.3.9", "extension-v0.3.10", "extension-v0.2.11"].map((t) => listed(t)))).toBe("0.3.10");
  });

  test("ignores drafts, pre-releases and tags that are not extension-v<x.y.z>", () => {
    const others = [listed("extension-v0.5.0", { isDraft: true }), listed("extension-v0.4.0", { isPrerelease: true }), listed("web-v9.0.0"), listed("v8.0.0"), listed("extension-v7.0"), listed("extension-v6.0.0-rc.1")];
    expect(latestRelease([...others, listed("extension-v0.3.6")])).toBe("0.3.6");
    expect(latestRelease(others)).toBeUndefined();
    expect(latestRelease([])).toBeUndefined();
  });
});

describe("submitToStore: running again for the same version", () => {
  test("a second run after a successful one neither uploads nor publishes again", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" } });
    await s.run("0.3.5");
    const result = await s.run("0.3.5");
    expect(result).toBe("already-submitted");
    expect(s.uploads()).toBe(1);
    expect(s.publishes()).toBe(1);
  });

  test("a version the store already published is left alone", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.5" } });
    expect(await s.run("0.3.5")).toBe("already-published");
    expect(s.uploads() + s.publishes()).toBe(0);
  });

  test("a version approved and staged by the store is left alone", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" }, submitted: { state: "STAGED", crxVersion: "0.3.5" } });
    expect(await s.run("0.3.5")).toBe("approved-not-published");
    expect(s.logs.join("\n")).toContain("Publish it in the Developer Dashboard");
    expect(s.uploads() + s.publishes()).toBe(0);
  });

  test("a rerun of an older version than the store has is skipped: the store never goes back", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.6" } });
    expect(await s.run("0.3.5")).toBe("store-is-newer");
    expect(s.uploads() + s.publishes()).toBe(0);
  });
});

describe("submitToStore: a failure is a thrown, readable error", () => {
  const OLD = { state: "PUBLISHED", crxVersion: "0.3.4" };

  test("an upload the API refuses fails naming the step, the HTTP status and the API's reason; nothing is published", async () => {
    const s = await setup({ published: OLD, fail: { upload: { status: 400, message: "Package version must be higher." } } });
    const error = await s.run("0.3.5").catch((e: Error) => e);
    expect((error as Error).message).toBe("Chrome Web Store upload failed: HTTP 400: Package version must be higher..");
    expect(s.publishes()).toBe(0);
  });

  test("an upload the store reports as FAILED stops before publish", async () => {
    const s = await setup({ published: OLD, uploadState: "FAILED" });
    await expect(s.run("0.3.5")).rejects.toThrow("upload of 0.3.5 ended as FAILED");
    expect(s.publishes()).toBe(0);
  });

  test("an upload that never leaves IN_PROGRESS fails instead of waiting forever", async () => {
    const s = await setup({ published: OLD, asyncUploadPolls: 0 });
    await expect(s.run("0.3.5", { maxUploadPolls: 3 })).rejects.toThrow("still IN_PROGRESS");
    expect(s.publishes()).toBe(0);
  });

  test("a publish the API refuses fails naming the step and status", async () => {
    const s = await setup({ published: OLD, fail: { publish: { status: 403, message: "The caller does not have permission" } } });
    await expect(s.run("0.3.5")).rejects.toThrow("Chrome Web Store publish failed: HTTP 403: The caller does not have permission");
  });

  test("a ZIP whose manifest the store reads as another version is not published", async () => {
    const s = await setup({ published: OLD });
    await expect(s.run("0.3.5", { zip: zipFor("0.3.9") })).rejects.toThrow("read version 0.3.9 from the uploaded ZIP, expected 0.3.5");
    expect(s.publishes()).toBe(0);
  });

  test("an async upload that the store read as another version is not left submitted: cancelled, and the run fails", async () => {
    const s = await setup({ published: OLD, asyncUploadPolls: 2, asyncReadsAs: "0.3.9" });
    await expect(s.run("0.3.5")).rejects.toThrow("read version 0.3.9 from the uploaded ZIP, expected 0.3.5");
    expect(s.store.calls.some((c) => c.url.endsWith(":cancelSubmission"))).toBe(true);
    expect(s.store.store.submitted?.state).toBe("CANCELLED");
  });

  test("an async upload that the store read as the expected version is submitted and kept", async () => {
    const s = await setup({ published: OLD, asyncUploadPolls: 2 });
    expect(await s.run("0.3.5")).toBe("submitted");
    expect(s.store.calls.some((c) => c.url.endsWith(":cancelSubmission"))).toBe(false);
    expect(s.store.store.submitted?.state).toBe("PENDING_REVIEW");
  });

  test("a synchronous upload read as another version still stops before publish", async () => {
    const s = await setup({ published: OLD });
    await expect(s.run("0.3.5", { zip: zipFor("0.3.9") })).rejects.toThrow("expected 0.3.5");
    expect(s.publishes()).toBe(0);
  });

  test("a version the store rejected is reported as rejected, not retried", async () => {
    const s = await setup({ published: OLD, submitted: { state: "REJECTED", crxVersion: "0.3.5" } });
    await expect(s.run("0.3.5")).rejects.toThrow("rejected 0.3.5");
    expect(s.uploads()).toBe(0);
  });

  test("a taken-down item stops everything", async () => {
    const s = await setup({ published: OLD, takenDown: true });
    await expect(s.run("0.3.5")).rejects.toThrow("taken down");
    expect(s.uploads()).toBe(0);
  });

  test("another version in review: nothing is uploaded and the outcome says the store is behind", async () => {
    const s = await setup({ published: OLD, submitted: { state: "PENDING_REVIEW", crxVersion: "0.3.5" } });
    expect(await s.run("0.3.6")).toBe("review-in-progress");
    expect(s.uploads() + s.publishes()).toBe(0);
    expect(s.logs.join("\n")).toContain("behind the GitHub release");
  });

  test("credentials Google rejects fail before any store call", async () => {
    const s = await setup({ published: OLD, fail: { token: { status: 400, message: "invalid_grant" } } });
    await expect(s.run("0.3.5")).rejects.toThrow("Google rejected the service account credentials (HTTP 400: invalid_grant)");
    expect(s.store.calls.every((c) => c.url.includes("oauth2"))).toBe(true);
  });

  test("a secret that is not a service account key says what is wrong without quoting it", async () => {
    const s = await setup({ published: OLD });
    const error = await s.run("0.3.5", { config: { serviceAccountKey: "{oops-secret-text", publisherId: PUBLISHER, itemId: ITEM } }).catch((e: Error) => e);
    expect((error as Error).message).toContain("not a service account JSON key");
    expect((error as Error).message).not.toContain("oops-secret-text");
  });
});

describe("no secret or token reaches the log or an error", () => {
  test("a full run logs neither the private key, the service account email, the token nor the IDs", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" } });
    await s.run("0.3.5");
    const everything = s.logs.join("\n");
    for (const secret of [s.key.privateKey, "ci@example.iam.gserviceaccount.com", FAKE_TOKEN, PUBLISHER, ITEM]) expect(everything).not.toContain(secret);
  });

  test("errors do not carry the token either", async () => {
    const s = await setup({ published: { state: "PUBLISHED", crxVersion: "0.3.4" }, fail: { publish: { status: 500, message: "boom" } } });
    const error = (await s.run("0.3.5").catch((e: Error) => e)) as Error;
    expect(error.message).not.toContain(FAKE_TOKEN);
    expect(error.message).not.toContain(s.key.privateKey);
  });
});

describe("accessToken: the service account JWT", () => {
  test("is a signed RS256 assertion for the Web Store scope, exchanged at Google's token endpoint", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
    const key = JSON.stringify({ client_email: "ci@example.iam.gserviceaccount.com", private_key: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` });
    let seen: { url: string; body: URLSearchParams } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, body: init.body as URLSearchParams };
      return new Response(JSON.stringify({ access_token: "tok" }));
    }) as unknown as typeof fetch;

    expect(await accessToken(fakeFetch, key, 1_700_000_000_000)).toBe("tok");

    expect(seen?.url).toBe("https://oauth2.googleapis.com/token");
    expect(seen?.body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = seen!.body.get("assertion")!.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      iss: "ci@example.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/chromewebstore",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(signature!, "base64url"), new TextEncoder().encode(`${header}.${claims}`));
    expect(valid).toBe(true);
  });
});
