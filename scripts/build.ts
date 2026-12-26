import { rm } from "node:fs/promises";
import tailwind from "bun-plugin-tailwind";

// dist/ is what Wrangler deploys: local demo account hints must never be inlined into it.
if (process.env.BUN_PUBLIC_LINKLOG_DEV_FIXTURES) {
  console.error("Refusing to build with BUN_PUBLIC_LINKLOG_DEV_FIXTURES set (local demo only).");
  process.exit(1);
}

/** One web's files. Each is bundled on its own, so neither carries a line of the other. */
async function build(entry: string, outdir: string) {
  await rm(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [entry],
    outdir,
    // The Worker answers index.html at any address (/settings/slack, /alerts): relative links would look for the
    // script and styles under that address, and get the page itself back.
    publicPath: "/",
    target: "browser",
    minify: true,
    sourcemap: "linked",
    plugins: [tailwind],
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    env: "BUN_PUBLIC_*",
  });
  for (const log of result.logs) console.log(log);
  if (!result.success) process.exit(1);
}

await build("./src/index.html", "dist");
await Bun.write("dist/privacy.html", Bun.file("src/privacy.html"));
await Bun.write("dist/_headers", Bun.file("src/_headers"));

// The operations web (docs/operations-web.md), which wrangler.ops.jsonc deploys apart. Its Worker sets the headers.
await build("./src/ops/index.html", "dist-ops");
