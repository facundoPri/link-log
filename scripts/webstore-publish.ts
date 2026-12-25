// Uploads the extension ZIP the GitHub release was built from to the Chrome Web Store and submits it
// for review (FAC-319). Runs in extension-release.yml after the package job, and in extension-store-sync.yml
// to catch up once a review ends (FAC-615); GitHub stays the source of truth for the artifact, the store
// lags it by the review.
//
//   bun scripts/webstore-publish.ts --check            writes configured=true|false to $GITHUB_OUTPUT
//   bun scripts/webstore-publish.ts <zip>              upload + publish (no-op without store secrets)
//   bun scripts/webstore-publish.ts --dry-run [<zip>]  the same flow against an in-memory fake store
//   bun scripts/webstore-publish.ts --latest-release=<file>
//                                                      writes version=<x.y.z> of the newest stable release in
//                                                      `gh release list --json tagName,isDraft,isPrerelease`
//
//   --version=<x.y.z>  the version the ZIP must be (default: apps/extension/package.json's)
//   --staged           once approved, the store waits for someone to publish it in the dashboard. Without it,
//                      the store publishes the version by itself on approval.
//
// Secrets (repository secrets, passed as env by the workflow step that runs this):
//   CWS_SERVICE_ACCOUNT_KEY  the service account's JSON key
//   CWS_PUBLISHER_ID         Developer Dashboard > Publisher > Settings
//   CWS_ITEM_ID              the 32-character item (extension) ID
// None of them set: the script skips and exits 0. Only some set: it fails, naming the missing ones.
// Nothing here prints a secret, a token or a response that could carry one.

import { appendFileSync } from "node:fs";
import { isOlderVersion, parseVersion } from "../src/browser/extensionVersion";

export type StoreConfig ={ serviceAccountKey: string; publisherId: string; itemId: string };

const SECRETS = [
  ["CWS_SERVICE_ACCOUNT_KEY", "serviceAccountKey"],
  ["CWS_PUBLISHER_ID", "publisherId"],
  ["CWS_ITEM_ID", "itemId"],
] as const;

/** The store secrets from env: none is "not configured" (skip), a partial set is an error. */
export function readConfig(env: Record<string, string | undefined>): { configured: false } | { configured: true; config: StoreConfig } {
  // A repository secret that was never created reaches the step as an empty string.
  const values = SECRETS.map(([name, key]) => ({ name, key, value: env[name]?.trim() ?? "" }));
  const missing = values.filter((v) => !v.value).map((v) => v.name);
  if (missing.length === values.length) return { configured: false };
  if (missing.length) {
    throw new Error(`Chrome Web Store secrets are partly configured; missing: ${missing.join(", ")}. Set all of ${SECRETS.map(([n]) => n).join(", ")}, or none to skip.`);
  }
  return { configured: true, config: Object.fromEntries(values.map((v) => [v.key, v.value])) as StoreConfig };
}

const SKIP_MESSAGE = "Chrome Web Store secrets are not set; skipping the store upload (the GitHub release is unaffected).";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://chromewebstore.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const REQUEST_TIMEOUT_MS = 120_000;

type Fetch = typeof fetch;
type Revision = { state?: string; distributionChannels?: { crxVersion?: string }[] };
export type ItemStatus = {
  submittedItemRevisionStatus?: Revision;
  publishedItemRevisionStatus?: Revision;
  lastAsyncUploadState?: string;
  takenDown?: boolean;
};
export type Outcome =
  | "submitted"
  | "already-submitted"
  | "already-published"
  | "store-is-newer"
  | "review-in-progress"
  | "approved-not-published"
  | "submission-cancelled";

/** A failure with a message meant for the run log: it never carries a secret, token or raw response body. */
export class StoreError extends Error {}

const base64url = (data: ArrayBuffer | string) =>
  Buffer.from(typeof data === "string" ? data : new Uint8Array(data)).toString("base64url");

function parseKey(serviceAccountKey: string): { email: string; privateKey: string } {
  // JSON.parse's own message can quote the secret; say only what is wrong.
  let parsed: { client_email?: unknown; private_key?: unknown } | null = null;
  try {
    parsed = JSON.parse(serviceAccountKey);
  } catch {}
  if (!parsed || typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw new StoreError("CWS_SERVICE_ACCOUNT_KEY is not a service account JSON key (it needs client_email and private_key).");
  }
  return { email: parsed.client_email, privateKey: parsed.private_key };
}

/** A short-lived access token for the service account (RFC 7523 JWT bearer grant). */
export async function accessToken(fetchFn: Fetch, serviceAccountKey: string, nowMs = Date.now()): Promise<string> {
  const { email, privateKey } = parseKey(serviceAccountKey);
  const iat = Math.floor(nowMs / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iss: email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }))}`;
  let signature: ArrayBuffer;
  try {
    const der = Buffer.from(privateKey.replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  } catch {
    throw new StoreError("CWS_SERVICE_ACCOUNT_KEY has a private_key that cannot sign (expected a PKCS#8 RSA key from the JSON key file).");
  }
  const response = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${base64url(signature)}` }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new StoreError(`Google rejected the service account credentials (HTTP ${response.status}${await apiMessage(response)}).`);
  const token = ((await response.json()) as { access_token?: string }).access_token;
  if (!token) throw new StoreError("Google's token response had no access_token.");
  return token;
}

/** ": <message>" from a Google error body, or "" — never the raw body, which could echo a credential. */
async function apiMessage(response: Response): Promise<string> {
  try {
    const message = ((await response.json()) as { error?: { message?: unknown } | string; error_description?: unknown }).error;
    const text = typeof message === "string" ? message : typeof message?.message === "string" ? message.message : "";
    return text ? `: ${text.slice(0, 300)}` : "";
  } catch {
    return "";
  }
}

/** The three calls the flow needs, over an injected fetch. */
export function createStoreClient(fetchFn: Fetch, token: string, publisherId: string, itemId: string) {
  const name = `publishers/${publisherId}/items/${itemId}`;
  async function call<T>(step: string, url: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetchFn(url, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      throw new StoreError(`Chrome Web Store ${step} could not reach the API: ${error instanceof Error ? error.message : "network error"}.`);
    }
    if (!response.ok) throw new StoreError(`Chrome Web Store ${step} failed: HTTP ${response.status}${await apiMessage(response)}.`);
    return (await response.json()) as T;
  }
  return {
    fetchStatus: () => call<ItemStatus>("fetchStatus", `${API}/v2/${name}:fetchStatus`, { method: "GET" }),
    upload: (zip: Uint8Array<ArrayBuffer>) =>
      call<{ uploadState?: string; crxVersion?: string }>("upload", `${API}/upload/v2/${name}:upload`, { method: "POST", body: zip }),
    publish: (staged: boolean) =>
      call<{ state?: string }>("publish", `${API}/v2/${name}:publish`, {
        method: "POST",
        ...(staged && { headers: { "content-type": "application/json" }, body: JSON.stringify({ publishType: "STAGED_PUBLISH" }) }),
      }),
    cancelSubmission: () => call<unknown>("cancelSubmission", `${API}/v2/${name}:cancelSubmission`, { method: "POST" }),
  };
}

type Release = { tagName: string; isDraft: boolean; isPrerelease: boolean };

/** The highest version among the stable `extension-v<x.y.z>` releases. */
export function latestRelease(releases: Release[]): string | undefined {
  return releases
    .filter((r) => !r.isDraft && !r.isPrerelease && r.tagName.startsWith("extension-v"))
    .map((r) => r.tagName.slice("extension-v".length))
    .filter((v) => parseVersion(v))
    .reduce<string | undefined>((a, b) => (!a || isOlderVersion(a, b) ? b : a), undefined);
}

/** The version in the ZIP's own manifest. */
export function zipVersion(path: string): string {
  const manifest = Bun.spawnSync(["unzip", "-p", path, "manifest.json"]);
  try {
    return String(JSON.parse(manifest.stdout.toString()).version);
  } catch {
    throw new StoreError(`Could not read manifest.json from ${path}.`);
  }
}

const versionOf = (revision?: Revision) => revision?.distributionChannels?.[0]?.crxVersion;

/** What the store already has decides whether to upload at all: a rerun must neither fail nor submit twice. */
export function decide(version: string, status: ItemStatus): Exclude<Outcome, "submitted"> | "upload" {
  if (status.takenDown) throw new StoreError("The store item has been taken down for a policy violation; check the Developer Dashboard before publishing.");
  const submitted = status.submittedItemRevisionStatus;
  const published = status.publishedItemRevisionStatus;
  const submittedVersion = versionOf(submitted);
  const publishedVersion = versionOf(published);

  if (submittedVersion === version) {
    if (submitted?.state === "PENDING_REVIEW" || submitted?.state === "STAGED") return "already-submitted";
    if (submitted?.state === "PUBLISHED" || submitted?.state === "PUBLISHED_TO_TESTERS") return "already-published";
    if (submitted?.state === "REJECTED") {
      throw new StoreError(`The store rejected ${version}. Fix what the Developer Dashboard says and raise the extension version; the same number cannot be submitted again.`);
    }
    // Someone withdrew it: a scheduled run must not send it again behind their back.
    if (submitted?.state === "CANCELLED" && publishedVersion !== version) return "submission-cancelled";
  }
  if (publishedVersion === version) return "already-published";

  const active = submitted?.state === "PENDING_REVIEW" || submitted?.state === "STAGED" ? submittedVersion : undefined;
  const newest = [publishedVersion, active].filter((v): v is string => !!v).reduce<string | undefined>((a, b) => (!a || isOlderVersion(a, b) ? b : a), undefined);
  if (newest && isOlderVersion(version, newest)) return "store-is-newer";
  // Publishing while another version is in review is not documented; wait for the review instead of guessing.
  if (submitted?.state === "PENDING_REVIEW") return "review-in-progress";
  // `publish` puts an approved version that is waiting live, instead of submitting the new one.
  if (submitted?.state === "STAGED") return "approved-not-published";
  return "upload";
}

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type SubmitOptions = {
  fetch: Fetch;
  config: StoreConfig;
  version: string;
  zip: Uint8Array<ArrayBuffer>;
  /** After approval, wait for someone to publish it in the dashboard instead of publishing by itself. */
  staged?: boolean;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** How many times to ask fetchStatus about an upload the store answered IN_PROGRESS. */
  maxUploadPolls?: number;
};

/** Uploads `zip` as `version` and submits it for review, unless the store already has that version. */
export async function submitToStore(options: SubmitOptions): Promise<Outcome> {
  const { config, version, zip } = options;
  const log = options.log ?? console.log;
  const sleep = options.sleep ?? sleepMs;
  const token = await accessToken(options.fetch, config.serviceAccountKey);
  const store = createStoreClient(options.fetch, token, config.publisherId, config.itemId);

  const decision = decide(version, await store.fetchStatus());
  if (decision !== "upload") {
    log(MESSAGES[decision](version));
    return decision;
  }

  log(`Uploading extension ${version} to the Chrome Web Store.`);
  const uploaded = await store.upload(zip);
  if (uploaded.uploadState === "IN_PROGRESS") {
    let finished = false;
    for (let poll = 0; poll < (options.maxUploadPolls ?? 30) && !finished; poll++) {
      await sleep(10_000);
      const state = (await store.fetchStatus()).lastAsyncUploadState;
      if (state === "FAILED" || state === "NOT_FOUND") throw new StoreError(`Chrome Web Store upload of ${version} ended as ${state}; see the Developer Dashboard.`);
      finished = state === "SUCCEEDED";
    }
    if (!finished) throw new StoreError(`Chrome Web Store upload of ${version} was still IN_PROGRESS after waiting; run the workflow again once the Developer Dashboard shows it finished.`);
  } else if (uploaded.uploadState !== "SUCCEEDED") {
    throw new StoreError(`Chrome Web Store upload of ${version} ended as ${uploaded.uploadState ?? "an unknown state"}; see the Developer Dashboard.`);
  } else if (uploaded.crxVersion && uploaded.crxVersion !== version) {
    throw new StoreError(`The store read version ${uploaded.crxVersion} from the uploaded ZIP, expected ${version}; not publishing.`);
  }

  log(`Submitting ${version} for review.`);
  const published = await store.publish(options.staged ?? false);
  if (!["PENDING_REVIEW", "STAGED", "PUBLISHED", "PUBLISHED_TO_TESTERS"].includes(published.state ?? "")) {
    throw new StoreError(`Chrome Web Store publish of ${version} returned state ${published.state ?? "(none)"}; see the Developer Dashboard.`);
  }

  // fetchStatus names no draft version, so after an async upload (whose response has no crxVersion) the
  // version the store read is first visible on the submitted revision. A wrong one must not stay in review.
  const after = (await store.fetchStatus()).submittedItemRevisionStatus;
  const submittedVersion = versionOf(after);
  if (submittedVersion && submittedVersion !== version) {
    await store.cancelSubmission();
    throw new StoreError(`The store read version ${submittedVersion} from the uploaded ZIP, expected ${version}; the submission was cancelled.`);
  }
  if (!submittedVersion) log(`Could not confirm which version the store submitted for ${version}; check the Developer Dashboard.`);
  log(`Store review status: ${after?.state ?? published.state} (${submittedVersion ?? version}).`);
  return "submitted";
}

const MESSAGES: Record<Exclude<Outcome, "submitted">, (version: string) => string> = {
  "already-submitted": (v) => `Extension ${v} is already submitted to the Chrome Web Store (in review or approved); nothing to do.`,
  "already-published": (v) => `Extension ${v} is already published on the Chrome Web Store; nothing to do.`,
  "store-is-newer": (v) => `The Chrome Web Store already has a version newer than ${v}; not uploading an older one.`,
  "review-in-progress": (v) =>
    `Another version is in review on the Chrome Web Store, so ${v} was not uploaded. The store stays behind the GitHub release until that review ends; the scheduled sync (extension-store-sync.yml) submits it afterwards.`,
  "approved-not-published": (v) =>
    `Another version is approved on the Chrome Web Store and waiting to be published, so ${v} was not uploaded. Publish that one in the Developer Dashboard; the scheduled sync (extension-store-sync.yml) submits ${v} afterwards.`,
  "submission-cancelled": (v) =>
    `The Chrome Web Store submission of ${v} was cancelled, so it was not sent again. Submit it from the Developer Dashboard, or raise the extension version.`,
};

/** The store is behind the GitHub release: the run ends green, with a warning on it. */
const BEHIND: Outcome[] = ["review-in-progress", "approved-not-published", "submission-cancelled"];

const arg = (args: string[], name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main(args: string[]) {
  if (args.includes("--dry-run")) return dryRun(args);

  const releases = arg(args, "latest-release");
  if (releases) {
    const version = latestRelease(await Bun.file(releases).json());
    if (!version) throw new StoreError("There is no stable extension release (extension-v<x.y.z>) on GitHub.");
    console.log(`The latest extension release is ${version}.`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
    return;
  }

  const configured = readConfig(process.env);
  if (args.includes("--check")) {
    console.log(configured.configured ? "Chrome Web Store secrets are set." : SKIP_MESSAGE);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `configured=${configured.configured}\n`);
    return;
  }
  if (!configured.configured) return void console.log(SKIP_MESSAGE);

  const version: string = arg(args, "version") ?? (await Bun.file("apps/extension/package.json").json()).version;
  const zipPath = args.find((a) => !a.startsWith("--"));
  if (!zipPath) throw new StoreError("Usage: bun scripts/webstore-publish.ts <path to linklog-extension-<version>.zip>");
  const file = Bun.file(zipPath);
  if (!(await file.exists())) throw new StoreError(`The extension ZIP ${zipPath} does not exist; the package job's artifact was not downloaded.`);
  // Before the store is asked: after an async upload it only shows the version once submitted.
  const zipped = zipVersion(zipPath);
  if (zipped !== version) throw new StoreError(`The ZIP is version ${zipped}, expected ${version}; nothing was uploaded.`);

  const outcome = await submitToStore({ fetch, config: configured.config, version, zip: new Uint8Array(await file.arrayBuffer()), staged: args.includes("--staged") });
  if (outcome !== "submitted" && BEHIND.includes(outcome)) console.log(`::warning title=Chrome Web Store behind GitHub::${MESSAGES[outcome](version)}`);
}

/** The whole flow against the in-memory fake store, with a throwaway key: no network, no credentials. */
async function dryRun(args: string[]) {
  const { fakeWebStore, zipFor } = await import("./lib/fake-webstore");
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"])) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const config: StoreConfig = {
    serviceAccountKey: JSON.stringify({ client_email: "dry-run@example.invalid", private_key: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` }),
    publisherId: "dry-run-publisher",
    itemId: "dry-run-item",
  };
  const version = arg(args, "version") ?? (await Bun.file("apps/extension/package.json").json()).version;
  const published = arg(args, "published") ?? "0.0.1";
  const submitted = arg(args, "submitted");
  const store = fakeWebStore(config.publisherId, config.itemId, {
    published: { state: "PUBLISHED", crxVersion: published },
    submitted: submitted ? { state: "PENDING_REVIEW", crxVersion: submitted } : undefined,
  });
  console.log(`Dry run against a fake store: version ${version}, store has ${published} published${submitted ? ` and ${submitted} in review` : ""}.`);
  const outcome = await submitToStore({ fetch: store.fetch, config, version, zip: zipFor(version), staged: args.includes("--staged"), sleep: async () => {} });
  console.log(`Outcome: ${outcome}. Requests: ${store.calls.map((c) => `${c.method} ${c.url.split("/").pop()}`).join(", ")}.`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error title=Chrome Web Store::${message}`);
    process.exit(1);
  }
}
