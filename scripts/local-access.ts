// A made-up Cloudflare Access for the local operations web (docs/operations-web.md). Like the real one it stands in front
// of the site, asks who you are, and hands every request on with a token it signed; the Worker checks that token with the
// same code as in production, against the keys this serves. Two things differ: it believes whatever address you pick, and
// its keys last as long as the process. A deployed Worker refuses its address (worker/ops/config.ts).
import { SignJWT, exportJWK, generateKeyPair, jwtVerify } from "jose";
import { proxyApi } from "../src/proxy";
import { HOST, LOCAL_AUDIENCE, LOCAL_GUEST, LOCAL_OPERATOR } from "./ports";

const COOKIE = "CF_Authorization";
const KID = "local";

const signInPage = (next: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Local Access</title><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;line-height:1.5">
<h1 style="font-size:1.25rem">Sign in to the local operations web</h1>
<p>This stands in for Cloudflare Access on this computer. Nothing is sent anywhere.</p>
${[[LOCAL_OPERATOR, "an operator of this server"], [LOCAL_GUEST, "somebody Access knows who is not an operator"]]
  .map(([email, who]) => `<form method="post" action="/cdn-cgi/access/login"><input type="hidden" name="next" value="${next}"><button name="email" value="${email}" style="font:inherit;margin:.25rem 0;padding:.5rem .75rem">Continue as ${email}</button> <small>${who}</small></form>`)
  .join("\n")}
</body></html>`;

/** Serves the site at `port`, with the operations Worker behind it at `upstream`. */
export async function startLocalAccess({ port, upstream }: { port: number; upstream: number }) {
  const issuer = `http://${HOST}:${port}`;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" }] };
  const sign = (email: string) => new SignJWT({ email, type: "app" }).setProtectedHeader({ alg: "RS256", kid: KID }).setIssuer(issuer).setAudience(LOCAL_AUDIENCE).setSubject(email).setIssuedAt().setExpirationTime("8h").sign(privateKey);
  /** A place on this site to go on to, never another one. */
  const nextOf = (value: string) => (/^\/(?![/\\])[\w\-./?=&]*$/.test(value) ? value : "/");
  const signedIn = (value: string) => ({ "set-cookie": `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax${value ? "" : "; Max-Age=0"}` });
  return Bun.serve({
    port,
    hostname: HOST,
    // The alerts' stream stays open and quiet for longer than Bun's ten seconds.
    idleTimeout: 60,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      if (pathname === "/cdn-cgi/access/certs") return Response.json(keys);
      if (pathname === "/cdn-cgi/access/logout") return new Response(null, { status: 303, headers: { location: "/", ...signedIn("") } });
      if (pathname === "/cdn-cgi/access/login" && request.method === "POST") {
        if (request.headers.get("origin") !== issuer) return new Response("Origin not allowed.", { status: 403 });
        const form = await request.formData(), email = String(form.get("email"));
        if (![LOCAL_OPERATOR, LOCAL_GUEST].includes(email)) return new Response("Unknown address.", { status: 400 });
        return new Response(null, { status: 303, headers: { location: nextOf(String(form.get("next"))), ...signedIn(await sign(email)) } });
      }
      const token = new RegExp(`(?:^|; )${COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
      const good = token && (await jwtVerify(token, publicKey, { issuer, audience: LOCAL_AUDIENCE }).then(() => true, () => false));
      if (!good) {
        if (request.headers.get("x-requested-with") === "XMLHttpRequest" || pathname.startsWith("/api/")) return new Response("Unauthorized", { status: 401 });
        return new Response(signInPage(nextOf(pathname + search)), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      const headers = new Headers(request.headers);
      // As the real one: what a browser wrote under this name never gets through.
      headers.set("cf-access-jwt-assertion", token);
      return proxyApi(new Request(request, { headers }), upstream);
    },
  });
}
