// Preloaded by tests/support/store-steps.ts into the scripts a workflow step runs: replaces `fetch` with the
// fake Chrome Web Store, so a step's real command runs with no network. The store's state lives in the JSON
// file at $FAKE_STORE_STATE, so it survives from one step, job and workflow run to the next.
// Never import scripts/webstore-publish.ts here: as the entry script it would run at that import, before
// `fetch` is replaced, and reach the network.
import { readFileSync, writeFileSync } from "node:fs";
import { type FakeStoreOptions, fakeWebStore, zipFor } from "../../scripts/lib/fake-webstore";

export type StoreState = FakeStoreOptions & { draft?: string; requests?: string[]; uploads?: { version: string; sha256: string }[] };

const path = process.env.FAKE_STORE_STATE;
if (!path) throw new Error("FAKE_STORE_STATE is not set.");
const state = JSON.parse(readFileSync(path, "utf8")) as StoreState;
const fake = fakeWebStore(process.env.CWS_PUBLISHER_ID ?? "", process.env.CWS_ITEM_ID ?? "", state);
fake.store.draft = state.draft;
const requests = state.requests ?? [];
const uploads = state.uploads ?? [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  requests.push(url.split(/[/:]/).pop()!);
  let sent = init;
  if (url.endsWith(":upload")) {
    // The real store reads the version from the ZIP's manifest; the fake one takes it as text.
    const zip = init!.body as Uint8Array<ArrayBuffer>;
    await Bun.write(`${path}.zip`, zip);
    const version = JSON.parse(Bun.spawnSync(["unzip", "-p", `${path}.zip`, "manifest.json"]).stdout.toString()).version as string;
    uploads.push({ version, sha256: new Bun.CryptoHasher("sha256").update(zip).digest("hex") });
    sent = { ...init, body: zipFor(version) };
  }
  return fake.fetch(input, sent);
}) as typeof fetch;

process.on("exit", () => {
  const { published, submitted, draft } = fake.store;
  writeFileSync(path, JSON.stringify({ ...state, published, submitted, draft, requests, uploads }));
});
