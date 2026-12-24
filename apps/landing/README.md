# Linklog landing page

Static marketing site for Linklog, built with Astro 7 and Tailwind v4. It ships plain HTML,
local styles, fonts, images and small scripts for the menu and motion controls.

```sh
bun run landing:dev       # http://localhost:4321
bun run landing:build     # static output in apps/landing/dist
bun run landing:preview   # serve the build
```

| Variable         | Default                          | Use                                    |
| ---------------- | -------------------------------- | -------------------------------------- |
| `PUBLIC_APP_URL` | `https://linklog.facundopri.com` | Target of every "Start your library"   |
| `LANDING_SITE`   | `https://linklog.facundopri.com` | Canonical URL, `og:url` and `og:image` (CI sets the workers.dev URL) |

## Deploy

The landing is its own assets-only Worker, `linklog-landing` (`wrangler.jsonc` here), separate from
the app's `wrangler.jsonc`: deploying one never touches the other.

- **Production.** `.github/workflows/deploy-landing.yml` builds and runs `wrangler deploy` on every
  push to main that changes `apps/landing/` (or a manual run). It is served at
  https://linklog-landing.facundo-prieto321.workers.dev.
- **Pull requests.** `.github/workflows/landing-preview.yml` publishes a Workers Preview named
  `pr-<number>` for a same-repository PR that changes `apps/landing/`, and comments its URL on the
  PR. The build runs without credentials; closing the PR deletes the preview.

To serve it from your own domain: add
`"routes": [{ "pattern": "<host>", "custom_domain": true }]` to `wrangler.jsonc` (the zone must be
on the same Cloudflare account) and set the `LANDING_SITE` repository variable to `https://<host>`
so canonical and social URLs follow. Set the variable before pushing the route, or rerun
Deploy landing afterwards: the pages are built at deploy time. Never use the app's `linklog.facundopri.com`.

## How to verify changes

Run these from the repository root after `bun install`.

```sh
bun test tests/landing.test.ts tests/extension-version.test.ts
bun run landing:build
bun apps/landing/qa/browser.ts
```

The Bun tests compile the home page and 404 in a temporary directory. They check the Chrome Web
Store destination, app links, public copy, metadata and FAQ schema against the resulting HTML.
The browser check needs Playwright Chromium or `CHROME_PATH` pointing to Chrome. It serves only
the static build on a temporary loopback port and blocks third-party requests. It checks narrow
and wide viewports, keyboard controls, the sample lens, JavaScript disabled, motion preferences,
pause and resume, and the 404 link. Look for screenshots in `.cache/landing-qa/`.

## Content

- Edit destinations in `src/data/site.ts`. Keep the store listing in sync with the app.
- Edit the FAQ in `src/data/faq.ts`. The visible answers and FAQPage schema share that data.
- The Library, Lens and Autogroup examples use the same fictional pages in `src/data/demo.ts`.
  The lens uses native radio buttons so visitors can compare answers with JavaScript disabled.
  The demos never request access to a visitor’s tabs or account.
- Check claims against the product README and Browser documentation. Running Auto-tag is an
  explicit action. The logo, green palette and tag colors follow the library.
- Local assets include Urbanist (see `public/fonts/OFL.txt`), Geist, Phosphor icons, Chrome
  and GitHub marks (see `public/icons/icons-credits.json`) and small WebP thumbnails
  (see `public/previews/photographs.txt`). Keep the 1200 × 630 social card in sync with the hero.
