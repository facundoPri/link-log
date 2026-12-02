// A same-origin front for a verify-linklog instance that does what Cloudflare does in production and the
// local stack does not: compress text responses (the Bun UI server and Wrangler send them raw). Without it,
// a throttled mobile profile would download 4.5 MB of library JSON instead of the ~390 KB production sends.
// Everything else (paths, cookies, ETags, status codes) is forwarded untouched.
import { brotliCompressSync, constants } from "node:zlib";

const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg)/;

export function startProxy(upstream: string) {
  const cache = new Map<string, { etag: string; body: Uint8Array }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.delete("accept-encoding");
      headers.delete("host");
      // The app trusts only its own origin for writes; this front stands in for it, as the production hostname does.
      if (headers.has("origin")) headers.set("origin", upstream);
      if (headers.has("referer")) headers.set("referer", `${upstream}/`);
      const response = await fetch(`${upstream}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
        redirect: "manual",
      });
      const out = new Headers(response.headers);
      const type = out.get("content-type") ?? "";
      const wantsBr = (request.headers.get("accept-encoding") ?? "").includes("br");
      if (!wantsBr || !COMPRESSIBLE.test(type) || request.method === "HEAD" || response.status === 304 || !response.body) {
        out.delete("content-encoding");
        return new Response(response.status === 304 ? null : response.body, { status: response.status, headers: out });
      }
      const etag = out.get("etag");
      const hit = etag ? cache.get(url.pathname) : undefined;
      let body: Uint8Array;
      if (hit && hit.etag === etag) body = hit.body;
      else {
        // Quality 4 is what Cloudflare uses for dynamic responses.
        body = brotliCompressSync(new Uint8Array(await response.arrayBuffer()), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
        if (etag) cache.set(url.pathname, { etag, body });
      }
      out.set("content-encoding", "br");
      out.set("content-length", String(body.byteLength));
      out.set("vary", "Accept-Encoding");
      return new Response(body as unknown as BodyInit, { status: response.status, headers: out });
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
