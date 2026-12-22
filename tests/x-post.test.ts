import { afterEach, expect, test } from "bun:test";
import { adapterFor } from "../worker/adapters";
import { composeSocial } from "../worker/handlers/extract";

const id = "2019881223666233717";
const page = `https://x.com/XDevelopers/status/${id}`;
const post = {
  id_str: id, user: { name: "Developers", screen_name: "XDevelopers" },
  text: "Officially launching X API Pay-Per-Use\n\nhttps://t.co/FS66GuIYJD",
  entities: { urls: [{ url: "https://t.co/FS66GuIYJD", expanded_url: "http://developer.x.com" }] },
};
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

function serve(primary: Response, fallback = new Response(null, { status: 404 }), privateHost = "") {
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const data = url.searchParams.get("name") === privateHost ? "127.0.0.1" : "93.184.215.14";
      return Response.json({ Answer: [{ type: 1, data }] });
    }
    requests.push(request);
    if (url.hostname === "cdn.syndication.twimg.com") return primary;
    if (url.hostname === "publish.x.com") return fallback;
    return new Response("<title>X</title>", { headers: { "Content-Type": "text/html" } });
  }) as typeof fetch;
  return requests;
}

function discover(url = page) {
  return adapterFor(url).discover!({} as Env, url, { id: "job", batch_id: "batch", link_id: "link" });
}

test("X632 extracts the exact public post even when its page has only a preview", async () => {
  const requests = serve(Response.json(post));
  const result = await discover(page + "?private=ignored#fragment");
  expect(result).toMatchObject({
    title: "Developers (@XDevelopers) on X", source: "x-post",
    text: "Officially launching X API Pay-Per-Use\n\n[developer.x.com](http://developer.x.com/)",
    media: [], details: { type: "x-post", completeness: "verified", issues: [] },
  });
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0]!.url).searchParams.get("id")).toBe(id);
  expect(requests[0]!.url).not.toContain("private");
});

const embed = {
  url: page, author_name: "Developers", author_url: "https://x.com/XDevelopers",
  html: `<blockquote class="twitter-tweet"><p>News &amp; notes<br>See <a href="https://t.co/link">the update</a></p>&mdash; Developers <a href="${page}?ref_src=twsrc">February</a></blockquote><script>noise</script>`,
};

test("X632 accepts status aliases but never an ID prefix or lookalike host", () => {
  for (const url of [page, page + "/photo/1", page + "/quotes", page + "/analytics", "https://mobile.twitter.com/i/web/status/12?lang=en", "https://x.com/i/status/12"])
    expect(adapterFor(url).name).toBe("x");
  for (const url of [page + "wrong", page + "/more", "https://x.com.evil.example/i/status/12", "https://user@x.com/i/status/12"])
    expect(adapterFor(url).name).not.toBe("x");
});

test("X632 keeps seven photos in order and ignores quoted media", async () => {
  const urls = ["HY9oPZjW8AA6ZJJ", "HY9m9ZOXMAAfqak", "HY9m9ZhXUAANtVm", "HY9m9ZVW8AA6nia", "HY9m9ZNXsAAwvwo", "HY9m9ZYW0AAkxIU", "HY9m9ZZWoAAuLox"]
    .map(name => `https://pbs.twimg.com/media/${name}.jpg`);
  const nasa = {
    id_str: "2130037478379663637", text: "Seven images. Hundreds of thousands of light-years in view. Take it all in. https://t.co/eQh0qneSlW",
    entities: { media: [{ url: "https://t.co/eQh0qneSlW" }] },
    user: { name: "NASA", screen_name: "NASA" }, photos: urls.map(url => ({ url })),
    mediaDetails: urls.map(media_url_https => ({ type: "photo", media_url_https })),
    quoted_tweet: { ...post, mediaDetails: [{ type: "photo", media_url_https: "https://pbs.twimg.com/other.jpg" }] },
  };
  serve(Response.json(nasa));
  const result = await discover("https://x.com/NASA/status/2130037478379663637");
  expect(result.details.completeness).toBe("verified");
  expect(result.text).toBe("Seven images. Hundreds of thousands of light-years in view. Take it all in.");
  expect(result.media[0]?.url).toEndWith("?format=jpg&name=large");
  expect(result.media.map(m => [m.position, m.kind, m.preview_url])).toEqual(urls.map((url, i) => [i, "image", url]));
});

test("X632 uses only the poster for video and animated GIFs", async () => {
  const poster = "https://pbs.twimg.com/media/HYipmHoawAAqYaN.jpg";
  for (const type of ["video", "animated_gif"]) {
    serve(Response.json({ ...post, mediaDetails: [{ type, media_url_https: poster, video_info: { variants: [{ url: "https://video.twimg.com/movie.mp4" }] } }] }));
    const result = await discover();
    expect(result.media).toMatchObject([{ kind: "video", url: poster, preview_url: poster }]);
    expect(result.details.completeness).toBe("verified");
  }
});

test("X632 reports unsafe or missing previews without borrowing another attachment", async () => {
  const urls = ["https://pbs.twimg.com.evil.example/image", "https://a@pbs.twimg.com/image", "http://pbs.twimg.com/image", "https://pbs.twimg.com:8080/image", "https://pbs.twimg.com/ok.jpg"];
  serve(Response.json({ ...post, mediaDetails: urls.map(media_url_https => ({ type: "photo", media_url_https })) }));
  const result = await discover();
  expect(result.media).toMatchObject([{ media_key: "4", position: 4, preview_url: urls[4] }]);
  expect(composeSocial(result, []).state).toBe("partial");
  serve(Response.json({ ...post, photos: [{ url: urls[4] }] }));
  expect((await discover()).details.completeness).toBe("unverified");
});

test("X632 includes only the explicitly identified reply parent", async () => {
  const reply = { ...post, in_reply_to_status_id_str: "123", parent: { id_str: "123", text: "First &amp; original post", user: { screen_name: "parent" } } };
  serve(Response.json(reply));
  expect((await discover()).text).toEndWith("Replying to @parent: First & original post");
  serve(Response.json({ ...reply, in_reply_to_status_id_str: "124" }));
  const result = await discover();
  expect(result.text).not.toContain("original post");
  expect(result.details.completeness).toBe("unverified");
});

test("X632 never treats a shortened post or an article stub as complete", async () => {
  for (const fields of [{ text: "Cut… https://t.co/test" }, { truncated: true }, { note_tweet: {} }, { article: {} }]) {
    serve(Response.json({ ...post, ...fields }));
    const result = composeSocial(await discover(), []);
    expect(result.state).toBe("partial");
    expect(result.markdown).toMatch(/first part|article/);
  }
  serve(Response.json({ ...post, text: "Cut…", note_tweet: { text: "Full text https://t.co/FS66GuIYJD", entity_set: post.entities } }));
  expect(await discover()).toMatchObject({ text: "Full text [developer.x.com](http://developer.x.com/)", details: { completeness: "verified" } });
});

test("X632 falls back to partial oEmbed text with no private parameters or HTML", async () => {
  for (const primary of [
    new Response(null, { status: 403 }), new Response("<title>X</title>"),
    new Response(" ".repeat(1_000_001), { headers: { "Content-Type": "application/json" } }),
    new Response("{", { headers: { "Content-Type": "application/json" } }),
    Response.json({ ...post, id_str: "2019881223666233718" }),
    Response.json({ ...post, text: "", quoted_tweet: post }),
  ]) {
    const requests = serve(primary, Response.json(embed));
    const result = await discover(page + "?secret=1#private");
    expect(result).toMatchObject({ source: "x-post", title: "Developers (@XDevelopers) on X", text: "News & notes\nSee the update", media: [] });
    expect(composeSocial(result, []).state).toBe("partial");
    expect(result.details.issues.join(" ")).toContain("oEmbed");
    expect(new URL(requests[1]!.url).searchParams.get("url")).toBe(`https://x.com/i/status/${id}`);
  }
});

test("X632 refuses mismatched oEmbed IDs, including a wrong permalink with the right ID in the text", async () => {
  for (const fields of [
    { url: page + "1" }, { url: page.replace("x.com", "x.com.example") },
    { html: embed.html.replace(page, page + "1").replace("https://t.co/link", page) },
    { html: embed.html + embed.html }, { author_url: "https://x.com/other" },
  ]) {
    serve(Response.json({}), Response.json({ ...embed, ...fields }));
    await expect(discover()).rejects.toThrow("exact X post");
  }
});

test("X632 refuses redirects and checks DNS for both embed hosts", async () => {
  const redirect = () => Response.redirect("https://private.example/", 302);
  const requests = serve(redirect(), redirect());
  await expect(discover()).rejects.toThrow();
  expect(requests.map(r => [new URL(r.url).hostname, r.redirect])).toEqual([["cdn.syndication.twimg.com", "manual"], ["publish.x.com", "manual"]]);
  const direct = serve(Response.json(post), Response.json(embed), "cdn.syndication.twimg.com");
  expect((await discover()).details.completeness).toBe("unverified");
  expect(direct).toHaveLength(1);
  const blocked = serve(redirect(), Response.json(embed), "publish.x.com");
  await expect(discover()).rejects.toThrow("Not a public destination");
  expect(blocked).toHaveLength(1);
});

test("X632 does not infer a missing post when the official lookup is temporarily unavailable", async () => {
  serve(new Response(null, { status: 404 }), new Response(null, { status: 503 }));
  await expect(discover()).rejects.toMatchObject({ reason: "site_error" });
});

test("X632 reports a missing post without calling Browser Run", async () => {
  const requests = serve(new Response(null, { status: 404 }));
  await expect(discover()).rejects.toMatchObject({ reason: "not_found" });
  expect(requests).toHaveLength(2);
});
