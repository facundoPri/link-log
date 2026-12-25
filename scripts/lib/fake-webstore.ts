// An in-memory stand-in for the Chrome Web Store v2 API and Google's token endpoint, behind a `fetch`
// function. Used by the store tests (tests/support/ too) and by `webstore-publish.ts --dry-run`; nothing here
// reaches the network. The "ZIP" it accepts is the UTF-8 text of the version it claims (zipFor("0.3.6")).
// Mirrors only what scripts/webstore-publish.ts relies on, from developer.chrome.com/docs/webstore/api.
import { isOlderVersion } from "../../src/browser/extensionVersion";

export const FAKE_TOKEN = "fake-access-token";
export const zipFor = (version: string) => new TextEncoder().encode(version);

/** A service account key nobody issued: it signs, and only the fake token endpoint accepts it. */
export async function throwawayServiceAccountKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"])) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  return JSON.stringify({ client_email: "nobody@example.invalid", private_key: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` });
}

type Revision = { state: string; crxVersion: string; publishType?: string };

export type FakeStoreOptions = {
  published?: Revision;
  submitted?: Revision;
  takenDown?: boolean;
  /** Upload answers IN_PROGRESS and reports SUCCEEDED from the n-th fetchStatus after it (0 = never finishes). */
  asyncUploadPolls?: number;
  /** With asyncUploadPolls: the version the store ends up reading from the package (default: the one uploaded). */
  asyncReadsAs?: string;
  /** Fails the endpoint (by method name) with this HTTP status and message. */
  fail?: Partial<Record<"token" | "upload" | "publish" | "fetchStatus", { status: number; message: string }>>;
  /** What upload reports for the package state instead of SUCCEEDED. */
  uploadState?: "FAILED" | "NOT_FOUND";
};

export function fakeWebStore(publisherId: string, itemId: string, options: FakeStoreOptions = {}) {
  const store = { ...options, draft: undefined as string | undefined, pendingAsync: undefined as string | undefined, polls: 0 };
  const calls: { method: string; url: string; auth: string | null }[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, message: string) => json({ error: { code: status, message } }, status);
  const name = `publishers/${publisherId}/items/${itemId}`;

  const status = () => ({
    name,
    itemId,
    publishedItemRevisionStatus: store.published && { state: store.published.state, distributionChannels: [{ crxVersion: store.published.crxVersion, deployPercentage: 100 }] },
    submittedItemRevisionStatus: store.submitted && { state: store.submitted.state, distributionChannels: [{ crxVersion: store.submitted.crxVersion, deployPercentage: 100 }] },
    lastAsyncUploadState: store.pendingAsync ? "IN_PROGRESS" : undefined,
    takenDown: store.takenDown ?? false,
    warned: false,
  });

  const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ method, url, auth });

    if (url === "https://oauth2.googleapis.com/token") {
      if (store.fail?.token) return error(store.fail.token.status, store.fail.token.message);
      return json({ access_token: FAKE_TOKEN, expires_in: 3600, token_type: "Bearer" });
    }
    if (auth !== `Bearer ${FAKE_TOKEN}`) return error(401, "Request had invalid authentication credentials.");

    const base = "https://chromewebstore.googleapis.com";
    if (url === `${base}/v2/${name}:fetchStatus` && method === "GET") {
      if (store.fail?.fetchStatus) return error(store.fail.fetchStatus.status, store.fail.fetchStatus.message);
      if (store.pendingAsync && store.asyncUploadPolls && ++store.polls >= store.asyncUploadPolls) {
        store.draft = store.asyncReadsAs ?? store.pendingAsync;
        store.pendingAsync = undefined;
        return json({ ...status(), lastAsyncUploadState: "SUCCEEDED" });
      }
      return json(status());
    }
    if (url === `${base}/upload/v2/${name}:upload` && method === "POST") {
      if (store.fail?.upload) return error(store.fail.upload.status, store.fail.upload.message);
      const version = new TextDecoder().decode(init?.body as Uint8Array);
      const known = [store.published?.crxVersion, store.submitted?.crxVersion, store.draft].filter((v): v is string => !!v);
      if (known.some((v) => v === version || isOlderVersion(version, v))) return error(400, `Version ${version} is not higher than ${known.join(", ")}.`);
      if (store.uploadState) return json({ name, itemId, uploadState: store.uploadState });
      if (store.asyncUploadPolls !== undefined) {
        store.pendingAsync = version;
        return json({ name, itemId, uploadState: "IN_PROGRESS" });
      }
      store.draft = version;
      return json({ name, itemId, crxVersion: version, uploadState: "SUCCEEDED" });
    }
    if (url === `${base}/v2/${name}:publish` && method === "POST") {
      if (store.fail?.publish) return error(store.fail.publish.status, store.fail.publish.message);
      // Publishing while an approved version waits (staged) puts that one live; it doesn't submit the draft.
      if (store.submitted?.state === "STAGED") {
        store.published = { state: "PUBLISHED", crxVersion: store.submitted.crxVersion };
        store.submitted = undefined;
        return json({ name, itemId, state: "PUBLISHED" });
      }
      if (!store.draft) return error(400, "No uploaded package to publish.");
      // Without a publishType the store publishes the version by itself once approved (DEFAULT_PUBLISH).
      const { publishType = "DEFAULT_PUBLISH" } = (init?.body ? JSON.parse(String(init.body)) : {}) as { publishType?: string };
      store.submitted = { state: "PENDING_REVIEW", crxVersion: store.draft, publishType };
      return json({ name, itemId, state: "PENDING_REVIEW" });
    }
    if (url === `${base}/v2/${name}:cancelSubmission` && method === "POST") {
      if (!store.submitted) return error(400, "No submission to cancel.");
      store.submitted = { ...store.submitted, state: "CANCELLED" };
      return json({ name, itemId });
    }
    return error(404, `fake web store: no route for ${method} ${url}`);
  };

  return { fetch: fetchFake as typeof fetch, calls, store };
}
