import { spyOn } from "bun:test";

/**
 * Replaces global fetch: DNS lookups answer a public address, and every other request goes to `site`, which
 * answers for the whole internet. Nothing leaves the machine. `requests` lists the site requests with the
 * simulated time of each.
 */
export function mockNetwork(site: (url: string) => Response) {
  const requests: { url: string; at: number }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "8.8.8.8" }] });
    requests.push({ url, at: Date.now() });
    return site(url);
  }) as typeof fetch);
  return { requests, restore: () => spy.mockRestore() };
}
