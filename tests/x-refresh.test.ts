import { afterEach, expect, test } from "bun:test";
import { resetClock, setup, tick } from "./worker-harness";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; resetClock(); });

const id = "1598038818472759297";
const url = `https://x.com/sama/status/${id}`;
async function saveX(redirect?: string, available = true, article = false) {
  const s = await setup();
  resetClock();
  tick(0);
  const calls: string[] = [];
  const source = { available, parent: true };
  globalThis.fetch = (async (input, init) => {
    const target = new URL(new Request(input, init).url);
    if (target.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.215.14" }] });
    calls.push(target.href);
    if (target.hostname === "cdn.syndication.twimg.com") return source.available ? Response.json({
      id_str: id, article: article ? {} : undefined, text: "A useful reply with more details", user: { name: "Sam Altman", screen_name: "sama" },
      in_reply_to_status_id_str: "121", parent: source.parent ? { id_str: "121", user: { screen_name: "parent" }, text: "Original post" } : null,
    }) : new Response(null, { status: 403 });
    if (target.hostname === "publish.x.com") return Response.json({
      url, author_name: "Sam Altman", author_url: "https://x.com/sama",
      html: `<blockquote class="twitter-tweet"><p>A useful reply</p><a href="${url}">Date</a></blockquote>`,
    });
    if (redirect && target.href === url) return Response.redirect(redirect);
    return new Response("<title>X</title>", { headers: { "Content-Type": "text/html" } });
  }) as typeof fetch;
  const { id: linkId } = (await s.api("/links", "POST", { url })).data;
  await s.runQueued();
  const link = () => s.db.query("SELECT * FROM links WHERE id=?").get(linkId) as Record<string, unknown>;
  return { ...s, calls, source, link, linkId };
}

test("X632 a page title of X gives way to the verified author's name", async () => {
  const s = await saveX();
  expect(s.link()).toMatchObject({ title: "Sam Altman (@sama) on X", content_source: "x-post" });
});

test("X632 an oEmbed-only refresh preserves a saved reply and its parent", async () => {
  const s = await saveX();
  const prior = s.link();
  s.source.available = false;
  await s.api("/batches", "POST", { kind: "extract", ids: [s.linkId] });
  await s.runQueued();
  expect(s.link()).toMatchObject({ content_state: "ready", content_key: prior.content_key, content_error: expect.stringContaining("X post") });
  expect((await s.api(`/links/${s.linkId}/content`)).data.markdown).toContain("Original post");
});

test("X632 preview redirects cannot silently switch the saved post or its adapter", async () => {
  for (const target of [url + "1", "https://example.org/elsewhere"]) {
    const s = await saveX(target);
    expect(s.calls).not.toContain(target);
    expect(s.link()).toMatchObject({ url, content_source: "x-post" });
  }
});

test("X632 a partial reply can stay unchanged or improve while its parent remains unavailable", async () => {
  const s = await saveX(undefined, false);
  s.db.run("UPDATE links SET description='A longer unrelated preview teaser'");
  for (const available of [false, true]) {
    s.source.available = available;
    s.source.parent = false;
    await s.api(`/links/${s.linkId}/retry`, "POST", { step: "content" });
    await s.runQueued();
    expect(s.db.query("SELECT count(*) AS n FROM jobs WHERE status='failed'").get()).toEqual({ n: 0 });
    expect(s.link().content_state).toBe("partial");
  }
  expect((await s.api(`/links/${s.linkId}/content`)).data.markdown).toContain("more details");
});

test("X632 a short preview cannot mask the loss of a parent on a partial refresh", async () => {
  const s = await saveX(undefined, true, true);
  s.db.run("UPDATE links SET description='Teaser'");
  s.source.parent = false;
  await s.api(`/links/${s.linkId}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect((await s.api(`/links/${s.linkId}/content`)).data.markdown).toContain("Original post");
});

test("X632 a metadata-only web shell can recover through oEmbed", async () => {
  const s = await saveX();
  s.source.available = false;
  s.r2.set("shell.md", '---\ntitle: "X"\ndescription: "X"\n---');
  s.db.run("UPDATE links SET content_key='shell.md',content_source='web',content_details=NULL,title='X',title_source='metadata'");
  await s.api(`/links/${s.linkId}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect(s.link()).toMatchObject({ title: "Sam Altman (@sama) on X", content_source: "x-post", content_state: "partial" });
});

test("X632 a partial post saved before text lengths were recorded can gain more context", async () => {
  const s = await saveX(undefined, false, true);
  s.db.run("UPDATE links SET content_details=json_remove(content_details,'$.post')");
  s.source.available = true;
  await s.api(`/links/${s.linkId}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect(s.link().content_state).toBe("partial");
  expect((await s.api(`/links/${s.linkId}/content`)).data.markdown).toContain("Original post");
});
