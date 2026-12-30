// mcp: Demo A creates a key in Settings that can save and search, connects the official MCP client with the address and
// secret of the command Settings shows, saves by URL, and searches by title, content, domain, tag and a lens result the
// app already had. Saving and searching start no AI and make no tag. Demo B, with the same link and names, and a key
// that only saves never see Demo A's library. A deleted link leaves the search, and a revoked key stops at once.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Journey } from "../scripts/journey";
import { openSection } from "../scripts/helpers";

async function connect(url: string, secret: string) {
  const mcp = new Client({ name: "verify-linklog", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
  return {
    tools: async () => (await mcp.listTools()).tools.map((t) => t.name).sort().join(),
    tool: async (name: string, args: Record<string, unknown> = {}) => {
      const r = await mcp.callTool({ name, arguments: args });
      return { ok: !r.isError, text: JSON.stringify(r.content), data: r.structuredContent as any };
    },
  };
}
const refused = (url: string, secret: string) => connect(url, secret).then(() => "connected", (e: Error) => String(e));

export default (async ({ page, api, apiAs, ui, fixture, step, check, shot, aria, note, d1 }) => {
  const stamp = `${Date.now() % 100000}`, name = `Assistant ${stamp}`, tag = `mcp-${stamp}`, lens = `Worth it ${stamp}`;
  const first = fixture("article-yes", "one"), second = fixture("article", "two"), missing = fixture("gone", "three");
  const b = apiAs(1);
  const ready = (as: typeof api, url: string) => check(`API: ${new URL(url).hostname} is fetched`, async () => {
    const l = await as.link(url);
    return l && !l.processing && l.content_state === "ready" && l;
  }, { timeout: 45_000 });

  await step("Create a key that can save and search");
  await page.getByRole("button", { name: "demo-a@linklog.test" }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await openSection(page, "API keys");
  const keys = page.getByRole("region", { name: "API keys" });
  await keys.getByLabel("Name").fill(name);
  const save = keys.getByRole("checkbox", { name: "Save links" }), search = keys.getByRole("checkbox", { name: "Search your library" });
  await check("A new key saves and doesn't search unless asked", async () => (await save.isChecked()) && !(await search.isChecked()));
  await save.click();
  await check("A key that can do nothing can't be created", () => keys.getByRole("button", { name: "Create key" }).isDisabled());
  await save.click();
  await search.click();
  await keys.getByRole("button", { name: "Create key" }).click();
  const command = await check("The command for Claude Code has this server and the secret", async () => {
    const text = (await keys.getByLabel("MCP command").textContent()) ?? "";
    return text.includes(`${ui}/api/mcp`) && /Bearer lk_[A-Za-z]{40,}/.test(text) && text;
  });
  const [, url, secret] = command.match(/linklog (\S+) --header "Authorization: Bearer (\S+)"/)!;
  const row = keys.getByRole("listitem").filter({ hasText: name });
  await check("The key's row says what it can do", () => row.getByText("Save links · Search your library").isVisible());
  await check("The next key doesn't search unless asked again", async () => (await save.isChecked()) && !(await search.isChecked()));
  await shot("01-key-created");
  await aria("01-key-created");

  await step("The client connects and sees three tools");
  const a = await connect(url!, secret!);
  await check("MCP: save_links, search_links and list_filters", async () => (await a.tools()) === "list_filters,save_links,search_links");

  await step("Save by URL: new, repeated and not a URL");
  // Another journey's work can still be running here, so AI is looked for on these links and in tags made meanwhile.
  const tagsBefore = (await api.library()).tags.length;
  const saved = await a.tool("save_links", { urls: [first, second, missing, "not a url"] });
  await note("02-save", saved.data);
  await check("MCP: three created, one rejected", () => saved.data.results.every((r: any) => r.status === "created") && saved.data.results.length === 3 && saved.data.rejected.length === 1);
  const again = await a.tool("save_links", { urls: [first] });
  await check("MCP: the same URL again is a duplicate with the same id", () => again.data.results[0].status === "duplicate" && again.data.results[0].id === saved.data.results[0].id);
  const one = await ready(api, first);
  await ready(api, second);
  const ids = saved.data.results.map((r: any) => r.id) as string[];
  const aiOn = () => {
    const marks = ids.map(() => "?").join();
    return {
      jobs: d1(`SELECT DISTINCT b.kind FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id IN (${marks}) ORDER BY 1`, ...ids).map((r) => r.kind).join(),
      lensResults: d1(`SELECT count(*) n FROM lens_results WHERE link_id IN (${marks})`, ...ids)[0]!.n,
      tagResults: d1(`SELECT count(*) n FROM tag_evaluations WHERE link_id IN (${marks})`, ...ids)[0]!.n,
      tags: d1(`SELECT count(*) n FROM link_tags WHERE link_id IN (${marks})`, ...ids)[0]!.n,
    };
  };
  const afterSave = aiOn();
  await note("03-work-after-saving", afterSave);
  await check("Saving only fetched the pages: no auto-tag, lens, result or tag", async () =>
    afterSave.jobs === "extract" && !afterSave.lensResults && !afterSave.tagResults && !afterSave.tags && (await api.library()).tags.length === tagsBefore);

  await step("The owner tags a link and runs a lens in the app; Demo B has the same link and names");
  await api.send("POST", "/lenses", { name: lens, type: "noul", question: "Is this page worth reading?", threshold: 0.8 });
  const lensId = (await api.library() as any).lenses.find((l: any) => l.name === lens).id;
  await api.send("PATCH", `/links/${one.id}`, { tags: [tag] });
  await api.send("POST", "/batches", { kind: "lens", lensId, ids: [one.id] });
  await check("API: the lens has a result", async () => (await api.link(first))?.lens_results?.length, { timeout: 45_000 });
  await b.send("POST", "/links", { url: first });
  const theirs = await ready(b, first);
  await b.send("POST", "/tags", { name: tag });
  const evaluated = aiOn();

  await step("Search by title, content, domain, tag and lens result, alone and together");
  const found = async (args: Record<string, unknown>) => (await a.tool("search_links", { limit: 50, ...args })).data.links.map((l: any) => l.id) as string[];
  const domain = one.domain as string;
  const filters = await a.tool("list_filters", { kind: "lenses", query: lens });
  await check("MCP: list_filters says what the lens can answer", () => filters.data.items[0].links === 1 && filters.data.items[0].values.map((v: any) => v.value).join() === "yes,unsure,no");
  await check("MCP: a word of the title finds it only in the title", async () => (await found({ query: "taggable", in: "title", domains: [domain] })).includes(one.id));
  await check("MCP: a word that is only in the content finds it there and not in titles", async () =>
    (await found({ query: "deterministic", in: "content" })).includes(one.id) && !(await found({ query: "deterministic", in: "title" })).length);
  const together = await a.tool("search_links", { query: "deterministic taggable", domains: [domain], tags: [tag], lenses: [{ lens, values: ["yes"] }] });
  await note("04-combined-search", together.data);
  await check("MCP: every filter together leaves that link, with a snippet", () => together.data.total === 1 && together.data.links[0].id === one.id && /deterministic/i.test(together.data.links[0].snippet));
  await check("MCP: a result the lens didn't give finds nothing", async () => !(await found({ tags: [tag], lenses: [{ lens, values: ["no"] }] })).length);
  const unknown = await a.tool("search_links", { tags: ["no such tag"] });
  await check("MCP: an unknown tag is an error, not a new tag", async () => !unknown.ok && unknown.text.includes("No tag called") && !(await api.library()).tags.some((t) => t.name === "no such tag"));
  const page1 = await a.tool("search_links", { limit: 1 }), page2 = await a.tool("search_links", { limit: 1, cursor: page1.data.nextCursor });
  await check("MCP: pages follow one another", () => page1.data.links.length === 1 && page2.data.links.length === 1 && page1.data.links[0].id !== page2.data.links[0].id);
  await check("Searching started no work", () => JSON.stringify(aiOn()) === JSON.stringify(evaluated));

  await step("Demo B and a key that only saves");
  const { key: bSecret, id: bKey } = await b.send("POST", "/api-keys", { name: `B ${stamp}`, access: ["read"] });
  await check("A key that only searches says so in its secret", () => /^lks_[A-Za-z]{40,}$/.test(bSecret));
  const bClient = await connect(url!, bSecret);
  const bAll = (await bClient.tool("search_links", { limit: 50 })).data;
  await check("MCP: Demo B finds their copy of the link and none of Demo A's", () => bAll.links.some((l: any) => l.id === theirs.id) && !bAll.links.some((l: any) => ids.includes(l.id)));
  await check("MCP: Demo B's tag of the same name has no links, and Demo A's lens doesn't exist there", async () =>
    (await bClient.tool("search_links", { tags: [tag] })).data.total === 0 && !(await bClient.tool("search_links", { lenses: [{ lens }] })).ok);
  await check("MCP: a key that only searches has no save tool, and the upload API refuses it", async () => {
    const r = await fetch(`${ui}/api/v1/links`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bSecret}` }, body: JSON.stringify({ url: second }) });
    return (await bClient.tools()) === "list_filters,search_links" && r.status === 403;
  });
  const { key: old } = await api.send("POST", "/auth/api-key/create", { name: `Old ${stamp}` });
  const oldClient = await connect(url!, old);
  await check("MCP: a key without permissions, as the ones from before, only saves", async () => (await oldClient.tools()) === "save_links");

  await step("Delete a link, then revoke the key");
  await api.send("POST", "/links/delete", { ids: [one.id] });
  await check("MCP: the deleted link is in no search", async () => !(await found({ query: "taggable" })).includes(one.id));
  await check("MCP: Demo B still has theirs", async () => (await bClient.tool("search_links", { query: "taggable", in: "title" })).data.links.some((l: any) => l.id === theirs.id));
  await b.send("POST", "/auth/api-key/update", { keyId: bKey, enabled: false });
  await check("MCP: a revoked key that only searches is refused, and works again once enabled", async () => {
    const off = await refused(url!, bSecret);
    await b.send("POST", "/auth/api-key/update", { keyId: bKey, enabled: true });
    return off !== "connected" && (await refused(url!, bSecret)) === "connected";
  });
  await row.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Revoke" }).click();
  await check("The key is in Revoked keys", () => keys.getByText(/^Revoked keys \(\d+\)$/).isVisible());
  const open = await a.tool("search_links").then(() => "answered", (e: Error) => String(e));
  await check("MCP: the connected client stops, and a new one can't connect", async () => open.includes("A valid API key is required.") && (await refused(url!, secret!)) !== "connected");
  await note("05-revoked", { open });
  await shot("05-revoked");
}) satisfies Journey;
