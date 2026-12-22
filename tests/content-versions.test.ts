import { afterEach, expect, test } from "bun:test";
import { fakes, resetClock, setup } from "./worker-harness";

afterEach(resetClock);

async function article() {
  const s = await setup();
  fakes.content = { markdown: "# First" };
  const { id } = (await s.api("/links", "POST", { url: "https://article.example/notes" })).data;
  await s.runQueued();
  const path = `/links/${id}/content`;
  const save = (version: number, markdown: string) => s.api(path, "PUT", { version, markdown });
  return { ...s, path, id, save };
}

test("manual edits and extraction keep the exact prior text until the link is deleted", async () => {
  const { api, path, id, db, save, runQueued, r2 } = await article();
  expect((await save(1, "# Second")).status).toBe(200);
  fakes.content = { markdown: "# Third" };
  await api("/batches", "POST", { kind: "extract", ids: [id] });
  await runQueued();
  expect((await api(`/links/${id}/versions`)).data.versions).toEqual([
    { version: 2, source: "manual", saved_at: expect.any(String) },
    { version: 1, source: "web", saved_at: expect.any(String) },
  ]);
  for (const [index, text] of ["# First", "# Second", "# Third"].entries())
    expect((await api(path + "?version=" + (index + 1))).data.markdown).toBe(text);
  expect((await api(path + "?version=4")).status).toBe(404);
  expect((await api(path + "?version=no")).status).toBe(400);
  expect((await api(path)).data.markdown).toBe("# Third");
  await api("/links/delete", "POST", { ids: [id] });
  expect(db.query("SELECT * FROM content_versions").all()).toEqual([]);
  expect(r2.size).toBe(0);
});

test("a stale editor cannot overwrite a new version or leave a stray object", async () => {
  const { save, api, path, r2 } = await article();
  const responses = await Promise.all([save(1, "one"), save(1, "two")]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await save(1, "stale")).status).toBe(409);
  expect((await api(path + "?version=1")).data.markdown).toBe("# First");
  expect(r2.size).toBe(2);
});

test("history never reads a foreign object even when the stored key is corrupt", async () => {
  const { save, api, path, db, r2 } = await article();
  await save(1, "second");
  r2.set("users/another/links/other/private.md", "private");
  db.exec("UPDATE content_versions SET content_key='users/another/links/other/private.md'");
  expect((await api(path + "?version=1")).status).toBe(404);
});
