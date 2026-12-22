import { FIXTURE_IP } from "./fixtures";

const reply = {
  id_str: "1598038818472759297",
  user: { name: "Sam Altman", screen_name: "sama" },
  text: "soon you will be able to have helpful assistants that talk to you, answer questions, and give advice. later you can have something that goes off and does tasks for you. eventually you can have something that goes off and discovers new knowledge for you.",
  entities: {},
  in_reply_to_status_id_str: "1598038817126027264",
  parent: {
    id_str: "1598038817126027264",
    user: { screen_name: "sama" },
    text: 'language interfaces are going to be a big deal, i think. talk to the computer (voice or text) and get what you want, for increasingly complex definitions of "want"!\n\nthis is an early demo of what\'s possible (still a lot of limitations--it\'s very much a research release).',
  },
};

export async function xFixture(url: URL, hit: (key: string) => Promise<number>): Promise<Response | undefined> {
  const host = url.hostname;
  if (host === "cloudflare-dns.com" && ["x.com", "cdn.syndication.twimg.com", "publish.x.com"].includes(url.searchParams.get("name") ?? ""))
    return Response.json({ Status: 0, Answer: [{ type: 1, data: FIXTURE_IP }] });
  if (host === "x.com" && url.pathname === `/sama/status/${reply.id_str}`)
    return new Response('<title>X</title><meta property="og:description" content="soon you will be able to have helpful assistants">', { headers: { "content-type": "text/html" } });
  if (host === "cdn.syndication.twimg.com" && url.searchParams.get("id") === reply.id_str)
    return await hit("X632 reply") === 1 ? new Response(null, { status: 503 }) : Response.json(reply);
  if (host === "publish.x.com" && url.searchParams.get("url") === `https://x.com/i/status/${reply.id_str}`)
    return new Response(null, { status: 503 });
}
