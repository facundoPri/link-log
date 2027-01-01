// extension-store-sync.yml (FAC-615): the store catches up with the latest release once a review ends. The
// workflow's own steps run here against fixture releases and the fake store: no network, no credentials.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { version } from "../apps/extension/package.json" with { type: "json" };
import { readWorkflow, type Step, storeWorld } from "./support/store-steps";

// Each step starts its own processes, as in Actions.
setDefaultTimeout(60_000);

const workflow = await readWorkflow("extension-store-sync.yml");
const release = await readWorkflow("extension-release.yml");
const sync = workflow.jobs.sync!;
const store = release.jobs.store!;

const worlds: { cleanup: () => void }[] = [];
afterEach(() => worlds.splice(0).forEach((w) => w.cleanup()));
async function world(options: Parameters<typeof storeWorld>[0]) {
  const w = await storeWorld(options);
  worlds.push(w);
  return w;
}

const live = (crxVersion: string) => ({ state: "PUBLISHED", crxVersion });
const inReview = (crxVersion: string) => ({ state: "PENDING_REVIEW", crxVersion });
const RELEASES = [{ version: "0.3.6" }, { version: "0.3.5" }, { version: "0.3.4" }];
const sent = (requests: string[] = []) => requests.filter((r) => ["upload", "publish", "cancelSubmission"].includes(r));

describe("the sync submits the latest release", () => {
  test("0.3.5 left review and 0.3.6 is out: uploads that release's exact ZIP and submits it once", async () => {
    const w = await world({ releases: RELEASES, store: { published: live("0.3.4"), submitted: inReview("0.3.5") } });
    expect(w.run(sync).ok).toBe(true);
    expect(sent(w.store().requests)).toEqual([]);

    w.setStore({ published: live("0.3.5"), submitted: undefined });
    const result = w.run(sync);
    expect(result.log).toContain("Submitting 0.3.6 for review");
    expect(result.ok).toBe(true);
    expect(sent(w.store().requests)).toEqual(["upload", "publish"]);
    expect(w.store().uploads).toEqual([{ version: "0.3.6", sha256: w.sha256["0.3.6"]! }]);
    expect(w.store().submitted).toEqual({ ...inReview("0.3.6"), publishType: "STAGED_PUBLISH" });

    expect(w.run(sync).ok).toBe(true);
    expect(sent(w.store().requests)).toEqual(["upload", "publish"]);
  });

  test("versions compare as numbers, whatever order GitHub lists them in", async () => {
    const w = await world({ releases: [{ version: "0.3.9" }, { version: "0.3.10" }, { version: "0.2.11" }], store: { published: live("0.3.9") } });
    expect(w.run(sync).ok).toBe(true);
    expect(w.store().uploads?.map((u) => u.version)).toEqual(["0.3.10"]);
  });

  test("drafts, pre-releases and other tags are not the latest release", async () => {
    const releases = [
      { version: "0.5.0", isDraft: true },
      { version: "0.4.0", isPrerelease: true },
      { version: "9.0.0", tagName: "web-v9.0.0" },
      { version: "0.3.8-rc.1" },
      ...RELEASES,
    ];
    const w = await world({ releases, store: { published: live("0.3.5") } });
    expect(w.run(sync).ok).toBe(true);
    expect(w.store().uploads?.map((u) => u.version)).toEqual(["0.3.6"]);
  });
});

describe("the sync has nothing to do: green, and nothing sent to the store", () => {
  test.each([
    ["the latest release is in review", false, { published: live("0.3.5"), submitted: inReview("0.3.6") }],
    ["it is approved, waiting to be published by hand", true, { published: live("0.3.5"), submitted: { state: "STAGED", crxVersion: "0.3.6" } }],
    ["it is published", false, { published: live("0.3.6") }],
    ["the store has a newer version", false, { published: live("0.3.7") }],
    ["another version is in review", true, { published: live("0.3.4"), submitted: inReview("0.3.5") }],
    ["another version is approved and not published yet", true, { published: live("0.3.4"), submitted: { state: "STAGED", crxVersion: "0.3.5" } }],
    ["its submission was cancelled", true, { published: live("0.3.5"), submitted: { state: "CANCELLED", crxVersion: "0.3.6" } }],
  ] as const)("%s", async (_, warns, state) => {
    const w = await world({ releases: RELEASES, store: state });
    const result = w.run(sync);
    expect(result.ok).toBe(true);
    expect(w.store().requests).toEqual(["token", "fetchStatus"]);
    // The store stays behind until someone or a review acts: said on the run, not only in its log.
    expect(result.log.includes("::warning")).toBe(warns);
  });

  test("no store secrets: only the check runs, GitHub and the store are not asked", async () => {
    const w = await world({ releases: RELEASES, store: { published: live("0.3.5") }, secrets: {} });
    const result = w.run(sync);
    expect(result.ok).toBe(true);
    expect(result.ran).toHaveLength(1);
    expect(w.ghCalls()).toEqual([]);
    expect(w.store().requests).toEqual([]);
  });
});

describe("the sync fails, with nothing submitted", () => {
  const BEHIND = { published: live("0.3.5") };

  test("only some secrets are set", async () => {
    const w = await world({ releases: RELEASES, store: BEHIND, secrets: { CWS_ITEM_ID: "fake-item" } });
    const result = w.run(sync);
    expect(result.ok).toBe(false);
    expect(result.log).toContain("CWS_PUBLISHER_ID");
    expect(w.store().requests).toEqual([]);
  });

  test.each([
    ["GitHub doesn't answer", { releases: RELEASES, githubDown: true }, "HTTP 502"],
    ["there is no stable release", { releases: [{ version: "0.3.6", isPrerelease: true }] }, "no stable extension release"],
    ["the latest release has no ZIP: an older one is not sent instead", { releases: [{ version: "0.3.6", zip: null }, { version: "0.3.5" }] }, "no assets match"],
    ["the ZIP holds another version", { releases: [{ version: "0.3.6", zip: "0.3.5" }] }, "The ZIP is version 0.3.5, expected 0.3.6"],
  ])("%s", async (_, options, message) => {
    const w = await world({ store: BEHIND, ...options });
    const result = w.run(sync);
    expect(result.ok).toBe(false);
    expect(result.log).toContain(message);
    expect(sent(w.store().requests)).toEqual([]);
  });

  test("the store rejected the latest release", async () => {
    const w = await world({ releases: RELEASES, store: { ...BEHIND, submitted: { state: "REJECTED", crxVersion: "0.3.6" } } });
    const result = w.run(sync);
    expect(result.ok).toBe(false);
    expect(result.log).toContain("rejected 0.3.6");
    expect(sent(w.store().requests)).toEqual([]);
  });

  test("the store refuses the upload", async () => {
    const w = await world({ releases: RELEASES, store: { ...BEHIND, fail: { upload: { status: 503, message: "Backend error" } } } });
    const result = w.run(sync);
    expect(result.ok).toBe(false);
    expect(result.log).toContain("HTTP 503: Backend error");
    expect(sent(w.store().requests)).toEqual(["upload"]);
  });

  // The store shows no draft version, so publishing it unseen could submit another one: a person does it.
  test("an upload whose publish failed is not published by a later run", async () => {
    const w = await world({ releases: RELEASES, store: { ...BEHIND, fail: { publish: { status: 503, message: "Backend error" } } } });
    expect(w.run(sync).ok).toBe(false);
    w.setStore({ fail: undefined });
    const again = w.run(sync);
    expect(again.ok).toBe(false);
    expect(again.log).toContain("Version 0.3.6 is not higher than");
    expect(sent(w.store().requests)).toEqual(["upload", "publish", "upload"]);
  });
});

describe("together with the release workflow's store job", () => {
  // That job sends the version the package has now.
  const needs = { "package.version": version }, releases = [{ version }, { version: "0.3.5" }];

  test("whichever runs first, the other finds the version submitted and sends nothing", async () => {
    for (const first of ["store", "sync"]) {
      const w = await world({ releases, store: { published: live("0.3.5") } });
      const run = (name: string) => (name === "store" ? w.run(store, needs) : w.run(sync));
      expect(run(first).ok).toBe(true);
      expect(run(first === "store" ? "sync" : "store").ok).toBe(true);
      expect(sent(w.store().requests)).toEqual(["upload", "publish"]);
    }
  });

  test("they share one concurrency group, and neither cancels the other's upload", () => {
    expect(sync.concurrency).toEqual({ group: "extension-store", "cancel-in-progress": false });
    expect(store.concurrency).toEqual(sync.concurrency!);
  });

  // GitHub keeps one pending run per group and cancels the older one: a sync in the release workflow's own
  // group could cancel a release that is waiting its turn.
  test("the sync is not in the group that queues releases", () => {
    expect(release.concurrency?.group).toBe("extension-release");
    expect(workflow.concurrency).toBeUndefined();
  });

  test("they set up, check the secrets and download the ZIP the same way", () => {
    const download = (steps: Step[]) => steps.find((s) => s.run?.includes("gh release download"))?.run;
    expect(download(sync.steps)).toBe(download(store.steps)!);
    const setup = (steps: Step[]) => steps.slice(0, 3).map(({ uses, with: w, id, env, run }) => ({ uses, with: w, id, env, run }));
    expect(setup(sync.steps)).toEqual(setup(store.steps));
  });
});

describe("what the sync may do", () => {
  test("runs on a schedule and by hand, only on main", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.on.schedule).toHaveLength(1);
    expect(sync.if).toBe("github.ref == 'refs/heads/main'");
  });

  test("its GitHub token only reads", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.jobs)).toEqual(["sync"]);
    expect(sync.permissions ?? workflow.permissions).toEqual({ contents: "read" });
    expect(sync.steps[0]!.with?.["persist-credentials"] as unknown).toBe(false);
  });

  test("secrets reach only the steps that run the script, never an action or the GitHub steps", () => {
    const withSecrets = sync.steps.filter((s) => JSON.stringify(s).includes("secrets."));
    expect(withSecrets).toHaveLength(2);
    for (const step of withSecrets) {
      expect(step.uses).toBeUndefined();
      expect(step.run).toStartWith("bun scripts/webstore-publish.ts ");
      expect(step.env?.GH_TOKEN).toBeUndefined();
    }
  });

  test("actions are pinned to a commit", () => {
    for (const step of sync.steps.filter((s) => s.uses)) expect(step.uses).toMatch(/^[^@]+@[0-9a-f]{40}$/);
  });
});
