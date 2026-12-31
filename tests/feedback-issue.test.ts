// FAC-639: a public GitHub issue made from a report, against a fake GitHub. The report is stored first and never lost;
// only text someone agreed to publish leaves Linklog, and one report never becomes two issues.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { FAKE_GITHUB_ENV, createFakeGithub } from "../qa/video/fake-github";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { OPS_VARS, opsClient } from "./support/ops";

type Who = { userId: string; cookie: string };
let db: TestD1, call: ReturnType<typeof client>, ana: Who, github: ReturnType<typeof createFakeGithub>;
/** Runs once, while the next request to GitHub is on its way. */
let meanwhile: (() => Promise<unknown>) | null = null;
const realFetch = globalThis.fetch;
const envOf = (over: Record<string, unknown> = {}) => makeEnv(db, { ...OPS_VARS, ...FAKE_GITHUB_ENV, ...over }).env;
const server = (over?: Record<string, unknown>) => client(envOf(over));
const ops = (...args: Parameters<ReturnType<typeof opsClient>>) => opsClient(envOf())(...args);

beforeEach(async () => {
  db = await TestD1.migrated();
  call = server();
  const { env } = makeEnv(db);
  ana = await testSession(env, "ana@example.test");
  github = createFakeGithub();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    if (new URL(request.url).origin !== "https://api.github.com") throw new Error(`Unexpected request to ${request.url}`);
    const run = meanwhile;
    meanwhile = null;
    await run?.();
    return github.handle(request);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  meanwhile = null;
  setSystemTime();
});

const issue = (over: Record<string, unknown> = {}) => ({ title: "The list jumps", body: "It jumps to the top after a delete.", consent: true, ...over });
const report = (over: Record<string, unknown> = {}) => ({ id: crypto.randomUUID(), kind: "bug", message: "PRIVATE: happens with my bank's page.", ...over });
const send = async (body: Record<string, unknown>, status = 201) => {
  const res = await call("/api/feedback", { cookie: ana.cookie, body });
  expect(res.status).toBe(status);
  return (await res.json()) as { id: string; issue: { state: string; url: string | null } | null };
};
const inbox = async () => ((await (await ops("/api/ops/feedback")).json()) as { items: Record<string, any>[] }).items;
const publish = (id: string, body: unknown = issue()) => ops(`/api/ops/feedback/${id}/issue`, { body });

describe("the author publishes", () => {
  test("the agreed text becomes an issue, and nothing else about the report or its author does", async () => {
    expect((await (await call("/api/feedback", { cookie: ana.cookie })).json()) as unknown).toEqual({ publicRepo: "qa-fake/linklog" });
    const body = report({ canContact: true, context: { screen: "browser", browser: "Chrome 140", width: 390 }, issue: issue() });
    expect(await send(body)).toEqual({ id: body.id, issue: { state: "published", url: "https://github.com/qa-fake/linklog/issues/1" } });
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0]!.title).toBe("The list jumps");
    expect(github.issues[0]!.body).toMatch(/^It jumps to the top after a delete\.\n\n---\nBug report sent from Linklog\. Reference: [0-9a-f-]{36}$/);
    for (const secret of ["PRIVATE", "bank", "ana@example.test", ana.userId, body.id, "Chrome", "390"]) expect(JSON.stringify(github.issues)).not.toContain(secret);
    expect(await inbox()).toMatchObject([{ id: body.id, message: "PRIVATE: happens with my bank's page.", issue: { state: "published", by: "author", number: 1, url: "https://github.com/qa-fake/linklog/issues/1" } }]);
  });

  test.each([
    ["without agreeing to publish it", { consent: false }],
    ["with an agreement that is not a clear yes", { consent: "yes" }],
    ["without a title", { title: " " }],
    ["with a title over 120 characters", { title: "a".repeat(121) }],
    ["with an email address", { body: "Write to ana@example.test please" }],
    ["with an email address in the title", { title: "ana@example.test can't sign in" }],
    ["with an API key", { body: `My key is lk_${"a".repeat(64)}` }],
    ["with an API key that only searches", { body: `My key is lks_${"a".repeat(64)}` }],
    ["with an API key stuck to other text", { body: `KEY_lk_${"a".repeat(64)}` }],
  ])("refuses public text %s, and stores and publishes nothing", async (_, over) => {
    await send(report({ issue: issue(over) }), 400);
    expect(github.issues).toEqual([]);
    expect(await inbox()).toEqual([]);
  });

  test("a link can't hide where it goes: GitHub shows it as it was reviewed", async () => {
    await send(report({ issue: issue({ body: "[Linklog](https://evil.example) [docs][1]\n[1]: https://evil.example" }) }));
    const body = github.issues[0]!.body;
    for (const active of ["](", "][", "]:"]) expect(body).not.toContain(active);
  });

  test("mentions, HTML, images and issue numbers in it are plain text on GitHub", async () => {
    await send(report({ issue: issue({ title: "Ping @someone", body: "@org/team see #12 <img src=x> ![pixel](https://t.example/p.png)" }) }));
    const { title, body } = github.issues[0]!;
    for (const active of ["@someone", "@org", "#12", "<img", "!["]) expect(title + body).not.toContain(active);
    expect((title + "\n" + body.split("\n")[0]).replaceAll("\u200b", "")).toBe("Ping @someone\n@org/team see #12 <img src=x> ![pixel](https://t.example/p.png)");
  });

  test.each([
    ["401", "access"],
    ["404", "access"],
    ["410", "issues_disabled"],
    ["422", "rejected"],
    ["429", "rate_limited"],
  ])("when GitHub answers %s the report is saved with the reason, and the author is told it was not published", async (status, error) => {
    const body = report({ issue: issue({ title: `Jumps [qa:${status}]` }) });
    expect(await send(body)).toEqual({ id: body.id, issue: { state: "failed", url: null } });
    expect(await inbox()).toMatchObject([{ id: body.id, message: body.message, issue: { state: "failed", error } }]);
    expect(github.issues).toEqual([]);
  });

  test("without a repository every report is private, and one that asked to be public is still saved", async () => {
    call = server({ FEEDBACK_GITHUB_TOKEN: undefined });
    expect((await (await call("/api/feedback", { cookie: ana.cookie })).json()) as unknown).toEqual({ publicRepo: null });
    expect(await send(report({ issue: issue() }))).toMatchObject({ issue: { state: "failed" } });
    expect(await inbox()).toMatchObject([{ issue: { state: "failed", error: "not_configured" } }]);
  });
});

describe("an operator publishes", () => {
  const text = (title = "The list jumps") => issue({ title, body: "Reviewed summary." });
  const state = async () => (await inbox())[0]!.issue as Record<string, unknown>;

  test("a private report becomes an issue only with the text the operator reviewed", async () => {
    const { id } = await send(report());
    const res = await publish(id, text());
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toMatchObject({ id, issue: { state: "published", by: "admin", number: 1, title: "The list jumps", body: "Reviewed summary." } });
    expect(JSON.stringify(github.issues)).not.toContain("PRIVATE");
    expect((await publish(id, issue({ consent: undefined }))).status).toBe(400);
    expect((await publish(crypto.randomUUID(), text())).status).toBe(404);
  });

  test("a failed issue can be tried again, and a published one never twice, however many clicks", async () => {
    const { id } = await send(report({ issue: issue({ title: "Jumps [qa:422-once]" }) }));
    expect(await state()).toMatchObject({ state: "failed", error: "rejected", title: "Jumps [qa:422-once]" });
    const clicks = await Promise.all([1, 2, 3].map(() => publish(id, text("Jumps [qa:422-once]"))));
    expect(clicks.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await state()).toMatchObject({ state: "published", error: null });
    expect((await publish(id, text())).status).toBe(409);
    expect(github.issues).toHaveLength(1);
  });

  test("when GitHub created the issue but the answer got lost, trying again finds it instead of making another", async () => {
    const { id, issue: told } = await send(report({ issue: issue({ title: "Jumps [qa:lost]" }) }));
    expect(told).toEqual({ state: "unknown", url: null });
    expect((await publish(id, text("Other words"))).status).toBe(200);
    expect(await state()).toMatchObject({ state: "published", number: 1, title: "Jumps [qa:lost]", by: "author" });
    expect(github.issues).toHaveLength(1);
  });

  test("when it isn't on GitHub yet, it waits two minutes before making another", async () => {
    const { id } = await send(report({ issue: issue({ title: "Jumps [qa:dropped]" }) }));
    const early = await publish(id, text("Jumps [qa:dropped]"));
    expect(early.status).toBe(409);
    expect((await early.json()) as unknown).toMatchObject({ code: "issue-unknown" });
    expect(await state()).toMatchObject({ state: "unknown" });
    setSystemTime(Date.now() + 121_000);
    expect((await publish(id, text("Jumps [qa:dropped]"))).status).toBe(200);
    expect(await state()).toMatchObject({ state: "published", number: 1 });
    expect(github.issues).toHaveLength(1);
  });

  test("a publication the server never finished can be taken up again after two minutes, and finds what it had made", async () => {
    const { id } = await send(report({ issue: issue() }));
    // The Worker stopped after GitHub created the issue and before it could store the outcome.
    db.sqlite.query("UPDATE feedback SET issue_state='sending',issue_number=NULL,issue_url=NULL").run();
    expect((await publish(id, text())).status).toBe(409);
    setSystemTime(Date.now() + 121_000);
    expect((await publish(id, text())).status).toBe(200);
    expect(await state()).toMatchObject({ state: "published", number: 1 });
    expect(github.issues).toHaveLength(1);
  });

  test("the author sending again after a lost answer gets the same issue, not another", async () => {
    const body = report({ issue: issue() });
    const first = await send(body);
    expect(await send(body, 200)).toEqual(first);
    expect(github.issues).toHaveLength(1);
    // Both copies at once: one publishes, and neither fails.
    const twice = report({ issue: issue() });
    const both = await Promise.all([1, 2].map(() => call("/api/feedback", { cookie: ana.cookie, body: twice })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(github.issues).toHaveLength(2);
    // The report was stored, and the Worker stopped before it tried to publish.
    const later = report();
    await send(later);
    expect(await send({ ...later, issue: issue({ title: "Another" }) }, 200)).toMatchObject({ issue: { state: "published" } });
    expect(github.issues).toHaveLength(3);
  });

  const setSensitive = (id: string, sensitive: boolean) => ops(`/api/ops/feedback/${id}`, { method: "PATCH", body: { sensitive } });
  test("a sensitive report is never published: the author's mark is final, the operators can take theirs back", async () => {
    const { id } = await send(report({ sensitive: true }));
    expect(await inbox()).toMatchObject([{ id, sensitive: "author" }]);
    expect((await publish(id, text())).status).toBe(409);
    expect((await setSensitive(id, false)).status).toBe(200);
    expect((await publish(id, text())).status).toBe(409);
    await send(report({ sensitive: true, issue: issue() }), 400);
    // Nor by sending it again without the mark.
    const marked = report({ sensitive: true });
    await send(marked);
    expect(await send({ ...marked, sensitive: false, issue: issue() }, 200)).toMatchObject({ issue: null });

    const { id: other } = await send(report());
    await setSensitive(other, true);
    expect((await publish(other, text())).status).toBe(409);
    expect(github.issues).toEqual([]);
    await setSensitive(other, false);
    expect((await publish(other, text())).status).toBe(200);
  });

  test("a report can't be marked as sensitive once it is public, or while it is being published", async () => {
    const { id } = await send(report());
    let during = 0;
    meanwhile = async () => void (during = (await setSensitive(id, true)).status);
    expect((await publish(id, text())).status).toBe(200);
    expect(during).toBe(409);
    expect((await setSensitive(id, true)).status).toBe(409);
    expect(await inbox()).toMatchObject([{ sensitive: null, issue: { state: "published" } }]);
  });

  test("a report deleted while GitHub is asked about it is not published", async () => {
    const { id } = await send(report({ issue: issue({ title: "Jumps [qa:dropped]" }) }));
    setSystemTime(Date.now() + 121_000);
    meanwhile = async () => db.sqlite.query("DELETE FROM feedback").run();
    expect((await publish(id, text())).status).toBe(404);
    expect(github.issues).toEqual([]);
  });

  test("nor is another report that took its id meanwhile", async () => {
    const { id } = await send(report({ issue: issue({ title: "Jumps [qa:dropped]" }) }));
    setSystemTime(Date.now() + 121_000);
    meanwhile = async () => {
      db.sqlite.query("DELETE FROM feedback").run();
      await send(report({ id, sensitive: true }));
    };
    expect((await publish(id, text())).status).toBe(404);
    expect(github.issues).toEqual([]);
    expect(await inbox()).toMatchObject([{ id, sensitive: "author", issue: null }]);
  });

  test("a lost answer is looked for in the repository that was asked, even if the server now uses another", async () => {
    const { id } = await send(report({ issue: issue({ title: "Jumps [qa:lost]" }) }));
    setSystemTime(Date.now() + 121_000);
    call = server({ FEEDBACK_GITHUB_REPO: "qa-fake/other" });
    expect((await publish(id, text())).status).toBe(200);
    expect(await state()).toMatchObject({ state: "published", url: "https://github.com/qa-fake/linklog/issues/1" });
    expect(github.issues).toHaveLength(1);
  });

  test("three public issues a day per user and twenty for everyone; past that the report is saved and an operator can publish it", async () => {
    setSystemTime(new Date("2026-12-24T01:00:00Z"));
    for (let i = 0; i < 3; i++) expect(await send(report({ issue: issue() }))).toMatchObject({ issue: { state: "published" } });
    const { id, issue: told } = await send(report({ issue: issue() }));
    expect(told).toEqual({ state: "failed", url: null });
    expect((await inbox()).find((i) => i.id === id)).toMatchObject({ issue: { state: "failed", error: "limit" } });
    expect((await publish(id, text())).status).toBe(200);
    db.sqlite.query("UPDATE app_rate_limits SET count=20 WHERE key='feedback-issues'").run();
    const ben = await testSession(makeEnv(db).env, "ben@example.test");
    const res = await call("/api/feedback", { cookie: ben.cookie, body: report({ issue: issue() }) });
    expect((await res.json()) as unknown).toMatchObject({ issue: { state: "failed" } });
    expect(github.issues).toHaveLength(4);
  });
});
