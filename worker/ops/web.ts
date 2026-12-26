// The operations web: a Worker of its own (wrangler.ops.jsonc) on its own address, behind Cloudflare Access. It holds no
// database, secret or setting. It serves the page in dist-ops/ and hands every /api request to the app's `Operations`
// entrypoint (worker/ops/app.ts), which decides who gets in.

type WebEnv = {
  ASSETS: Fetcher;
  /** The Linklog Worker's `Operations` entrypoint. */
  LINKLOG: Fetcher;
};

const PAGE_HEADERS = {
  // Fonts come from Google, as in the app. Nothing else outside is loaded or called.
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "private, no-cache",
};

/** Why there is no page, in one of `Operations`' own sentences, and the way to sign in as somebody else. */
const refusal = (why: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Linklog operations</title>
<body style="font-family:Inter,system-ui,sans-serif;max-width:28rem;margin:20vh auto 0;padding:0 1rem;line-height:1.5;color-scheme:light dark">
<h1 style="font-size:1.125rem">Linklog operations</h1><p>${why}</p><p><a href="/cdn-cgi/access/logout">Sign out</a></p></body></html>`;

export default {
  async fetch(request: Request, env: WebEnv) {
    const { pathname, origin } = new URL(request.url);
    if (pathname.startsWith("/api/")) return env.LINKLOG.fetch(request);
    // The page holds no data, but it is not public either: without Access in front, a stranger gets this and not the page.
    const token = request.headers.get("cf-access-jwt-assertion");
    const session = await env.LINKLOG.fetch(new Request(`${origin}/api/ops/session`, { headers: token ? { "cf-access-jwt-assertion": token } : {} }));
    if (!session.ok) {
      const { error } = (await session.json().catch(() => ({}))) as { error?: string };
      return new Response(refusal(error ?? "Linklog operations is not available."), { status: session.status, headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
    }
    await session.body?.cancel();
    const page = await env.ASSETS.fetch(request);
    const headers = new Headers(page.headers);
    for (const [name, value] of Object.entries(PAGE_HEADERS)) headers.set(name, value);
    return new Response(page.body, { status: page.status, headers });
  },
};
