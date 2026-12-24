# Linklog landing page

Static marketing site for Linklog, built with Astro 7 and Tailwind v4. It ships plain HTML,
one stylesheet and a few small scripts for the demos; no framework runtime.

```sh
bun run landing:dev       # http://localhost:4321
bun run landing:build     # static output in apps/landing/dist
bun run landing:preview   # serve the build
bun run landing:check     # build, then test it in headless Chromium (local only)
```

| Variable         | Default                          | Use                                    |
| ---------------- | -------------------------------- | -------------------------------------- |
| `PUBLIC_APP_URL` | `https://linklog.facundopri.com` | Target of every "Start your library"   |
| `LANDING_SITE`   | `https://linklog.facundopri.com` | Canonical URL, `og:url` and `og:image` (CI sets the workers.dev URL) |
| `CHROME_PATH`    | Playwright's headless Chromium   | Browser for `landing:check`            |

## Tests

- `tests/landing.test.ts` builds the site and reads the HTML: links, metadata, FAQ data, 404. It runs in
  `bun test`, so in CI too.
- `checks/browser.ts` opens the build in Chromium: overflow from 320 px, keyboard, pause, reduced motion,
  contrast, no JavaScript, no outside requests. CI has no browser, so run it before opening a PR. It covers
  Chromium only, not Safari or Firefox.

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

## Layout

```text
src/pages/index.astro        sections in order, JSON-LD (SoftwareApplication + FAQPage)
src/pages/404.astro          branded not found page
src/layouts/Base.astro       head, meta and social tags, skip link, nav, footer
src/components/              one file per section; LibraryWindow is the sample library, Showcase wraps
                             BrowserDemo; Icon.astro inlines Phosphor SVGs at build time
src/scripts/                 library.ts (open a sample link), browser.ts (tab demo loop)
src/scripts/motion.ts        shared helpers: reduced motion, in view, FLIP transitions
checks/browser.ts            browser checks of the build
src/data/                    sample library, FAQ copy, URLs
src/styles/global.css        tokens copied from src/index.css, named text styles, motion
public/og.png                1200x630 social image
```

The colors are the app's: the neutral ramp at hue 260, the green brand
`oklch(0.52 0.12 160)` and the eight tag hues. Change them in `global.css`.

## Page outline

Short copy; the sample data does the explaining. The page reads whole as it loads: opening a sample link is
optional, and only the tab demo moves.

1. **Hero.** "Your links and tabs, sorted the way you think." Start your library, then the Chrome Web Store
   item, then the app's Library with five sample links. Opening one (click, or ↑ ↓ as in the app) shows its
   text, its score for each tag and its lens answers.
2. **Reads the page, not just the link.** What Linklog keeps from web pages, YouTube, X and Instagram.
3. **Describe it once. Linklog keeps it in order.** The rule written for each sample tag and its threshold.
4. **Ask every link the same question.** Two lenses over the same five links.
5. **Browser.** The store link and the install guide, then a Chrome window that loops on its own: Autogroup suggests a
   group for each of eight tabs, Apply groups them and Save adds the new ones to the library. It has a pause button and stops off screen.
6. **Facts.** Privacy, keys, saved text and its versions, open source.
7. **FAQ.** Six short answers, also published as FAQPage structured data.
8. **Final CTA.** "Log it once. Find it whenever you need it."

## Content rules

Every claim on the page must match what the app does; check it in the code, not only in the README. Auto-tag, lenses
and Autogroup run when the user asks, never on save. There are no testimonials, customer counts or prices because
none exist yet; add them only from real sources. The page never shows provider costs or token counts.
Sample links live in `src/data/demo.ts`. Invented pages use `.example` hosts, so none is attributed to a real
publication; the sample video and post name only their platform.

The footer links the app's privacy policy. Not shipped yet: a terms page. There is no cookie consent because the
page sets no cookies and loads nothing from third parties.
