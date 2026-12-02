# Performance baseline, December 2026 (FAC-598)

Linklog on `main` at `56667b4`, with a seeded library of 1,500 links, measured on desktop and on an emulated phone.
This is the "before" for the FAC-597 epic. Nothing was fixed. Every number can be reproduced with the commands in
[How to repeat it](#how-to-repeat-it).

## Summary

- **Everything the user sees is paid for with the whole library.** The Worker returns every link with its tags, lens
  results and evaluations in one 4.4 MB JSON document (340 KB compressed). The page downloads and parses it on load, on
  every poll while a batch runs (every 1.8 s), and as the response of every write.
- **The list renders all 1,500 rows at once**: 52,548 DOM nodes, one 831 ms task on desktop and 3,049 ms on the phone
  profile, and nothing in the tree is memoized, so every state change (a keystroke, a filter, opening the inspector or the
  sidebar) re-renders all of it. Interactions cost 0.5 to 0.7 s on desktop and 1.3 to 3.0 s on the phone profile (INP "good" is 200 ms).
- **Counts are not slow on their own.** They are computed on the client from the full library (`Sidebar.tsx:58`, a few ms), so they
  show up as soon as the library is rendered. Their cost is that they need the whole payload.
- **Console: no error or warning comes from the app** on any screen the harness reached. The only entries are Chrome's own
  "Failed to load resource" lines for thumbnails that 404 (see [Console](#console)). The owner's errors were not reproduced
  and need their console output (see [What this does not cover](#what-this-does-not-cover)).

## Results

Median of 3 runs per flow and profile, each in a fresh browser context. Desktop: no CPU throttle, 10 Mbps / 40 ms RTT, 1440×900.
Mobile: 4× CPU throttle, 1.6 Mbps down / 750 Kbps up / 150 ms RTT, 390×844 at 3× with touch. Machine: Apple M5, 32 GB, macOS 27.
"Target" is a proposed bar for the fix tickets (desktop / mobile). Lower is better except fps. Interaction times (INP) are Event Timing:
from the input to the next paint.

| # | Flow | Metric | Desktop | Mobile | Target (desktop / mobile) |
|---|---|---|---:|---:|---|
| 1 | First load, cold cache | First rows visible | 1,816 ms | 7,985 ms | ≤ 600 / ≤ 2,500 ms |
| | | Main thread free (last long task ends) | 3,318 ms | 9,080 ms | ≤ 1,000 / ≤ 3,000 ms |
| | | Total blocking time (TBT) | 970 ms | 4,044 ms | ≤ 200 / ≤ 600 ms |
| | | First contentful paint | 488 ms | 2,376 ms | ≤ 400 / ≤ 1,800 ms |
| | | Data downloaded (9 requests) | 964 KB | 894 KB | library part ≤ 60 KB (now 340 KB) |
| | | DOM nodes / JS heap | 52,548 / 287 MB | 52,122 / 294 MB | ≤ 8,000 nodes |
| 1 | First load, warm cache | First rows visible | 1,411 ms | 6,315 ms | ≤ 500 / ≤ 2,000 ms |
| | | Main thread free / TBT | 2,996 / 918 ms | 7,255 / 3,710 ms | ≤ 800 / ≤ 2,500 ms; TBT ≤ 200 / ≤ 600 |
| | | Data downloaded | 342 KB | 342 KB | ≤ 60 KB |
| 2 | Scroll top to bottom (flick) | Average fps | 59.6 | 31.3 | ≥ 58 / ≥ 55 |
| | | Frame p95 / worst | 16.8 / 50 ms | 50.1 / 233 ms | p95 ≤ 20 ms |
| | | Dropped frames / frames over 33 ms | 10 / 2 | 1,170 / 412 | under 1% of frames over 33 ms |
| | | Long tasks while scrolling | 0 | 41 (TBT 239 ms) | 0 |
| 3 | Counts: correct numbers shown | After first load | 1,816 ms (with the rows) | n/a: in the sidebar sheet, see 4 | ≤ 300 ms after first rows |
| | | Data they need | the whole library: 1 request, 340 KB (4.4 MB parsed) | same | a response under 5 KB |
| | | After a change (Dismiss a link): click to count updated | 825 ms | 3,803 ms (row gone) | ≤ 300 / ≤ 1,000 ms |
| | | Response of that write | 340 KB (the whole library) | 340 KB | under 5 KB |
| 4 | Sidebar | Mobile: tap to sheet shown with the right counts | 1,748 ms (INP 1,744) | | INP ≤ 200 ms |
| | | Mobile: close (overlay tap) | 1,802 ms (INP 1,256) | | INP ≤ 200 ms |
| | | Desktop: collapse / expand to the rail (⌘\\) | 291 / 296 ms, worst frame 217 ms | n/a | worst frame ≤ 50 ms |
| 5 | Link in the side panel | Open: click to content rendered (INP) | 765 ms (600) | 2,705 ms (2,544) | INP ≤ 200 / ≤ 500 ms |
| | | Switch to another link (median) | 942 ms (INP worst 776) | 2,707 ms (INP worst 2,744) | INP ≤ 200 / ≤ 500 ms |
| | | Close (INP) | 672 ms | 2,480 ms | ≤ 200 / ≤ 500 ms |
| 6 | Search: type "async cache" | Keystroke INP median / worst | 112 / 296 ms | 392 / 976 ms | worst ≤ 200 / ≤ 500 ms |
| | | TBT while typing | 803 ms | 4,209 ms | ≤ 200 / ≤ 600 ms |
| | | Clear the search: until all rows are back | 655 ms | 2,553 ms | ≤ 300 / ≤ 1,000 ms |
| 6 | Filters (INP) | Tag on / tag off | 152 / 504 ms | 736 / 2,496 ms | ≤ 200 / ≤ 500 ms |
| | | Untagged / Needs attention / All links | 96 / 48 / 616 ms | 368 / 168 / 2,960 ms | ≤ 200 / ≤ 500 ms |
| | | Sort, and back | 448 / 464 ms | not driven (it is in the Filter menu) | ≤ 200 ms |
| 7 | One library refetch (what each poll and each refocus does) | Time, bytes | 417 ms, 340 KB | 1,953 ms, 340 KB | under 5 KB when nothing changed |
| | | Main thread blocked (TBT / busy) | 694 / 844 ms | 2,657 / 2,807 ms | ≤ 50 ms |
| 8 | Console | Errors and warnings from the app | 0 | 0 | 0 |

Reading the table:

- The list is where the time goes: rows 1, 5 and 6 share one cause (a 52k-node tree rebuilt on every change). Rows 3 and 7
  are the payload. Rows 2 and 4 on the phone are the browser painting and re-laying out that same tree.
- Run-to-run spread is small on desktop (load 1,812 to 1,899 ms, inspector open 701 to 821 ms) and larger on the phone profile
  (load 7,929 to 8,166 ms). Two sessions on two fresh instances (the main pass and the re-run, see
  [data/](data/)) differed by up to 30% for the phone's interactions (for example "All links" 4,386 vs 2,995 ms). Treat 30%
  as noise on the phone, and compare an "after" with the same method and the same seed.
- A refetch every 1.8 s (`POLL_MS`) while a batch runs blocks the main thread for 694 ms of every 1,800 ms on desktop and for
  2,657 ms on the phone profile, so on the phone the page cannot keep up with its own polling. That is arithmetic on row 7, not a
  measurement during a batch.
- "Main thread free" is the end of the last long task after load, and "TBT" is the sum of each long task's time over 50 ms.
  The first-input delay is not reported: the harness sends its first click after the load settles, so it only measures an idle page.

## What was measured

**Data.** `scripts/seed-perf-library.ts` fills a disposable verify-linklog instance (never an owner's account, never `.wrangler/state`):
1,500 links over about 400 days on 130 domains (Zipf), 26 tags (0 to 4 per link, 12% untagged, manual and auto with
evaluations: 3,303 tag rows), 7 library lenses and 1 Browser lens (noul, choice, multi and score, 5,192 results), 12 pinned
Browser groups, 7,939 done jobs in 9 batches, 55 links that need attention, and 60 links with real markdown (3 to 180 KB) in R2.
It is deterministic for a given `--seed`. Per link, the library response embeds the tags (616 KB in total), the lens results (1.6 MB) and the
evaluations (531 KB): about 2.8 MB of the 4.5 MB. A real library may split differently; the seed is a stand-in, not a copy of production.

**Build and server.** The instance serves the minified bundle (1.03 MB JS, 128 KB CSS) from Bun and the API from the local Worker on
local D1/R2. The local servers send responses uncompressed, so `scripts/perf/proxy.ts` sits in front and compresses them with
brotli (quality 4, as Cloudflare does for dynamic responses), keeping ETags. Without it the phone profile would download 4.5 MB instead of 340 KB.
Thumbnails and favicons (`img.perf.example`) are answered by the harness through CDP, so they cost decode and paint but no network; 3% of
thumbnails answer 404.

**Per flow** (`scripts/perf/baseline.ts`, all numbers read from the page, not from video):

1. *Load.* Cold: new context, empty HTTP cache, `goto`. Warm: `reload` in the same context (JS and CSS revalidate with 304; the library is `no-store`
   and downloads again). "First rows" is the paint after the first `[data-pick-id]` row exists (all 1,500 land in one commit, so first rows
   and all rows are the same instant). Data is CDP `encodedDataLength`. On desktop the counts are "correct" when the sidebar shows the numbers
   computed from `GET /api/library` (all, untagged, needs attention).
2. *Scroll.* One CDP scroll gesture from the top to the bottom of the list at 5,000 px/s (mouse) or 4,500 px/s (touch). A `requestAnimationFrame` loop
   records every frame interval; long tasks come from the Long Tasks observer.
3. *Counts.* The load flow (desktop), the sheet-open flow (mobile), and the Dismiss write: click "Dismiss" on a Needs attention row and wait for the
   count to change (desktop) or the row's Dismiss button to leave (mobile, where the counts are in a closed sheet).
4. *Sidebar.* Mobile: tap "Toggle sidebar", wait for the sheet with the right counts, then tap the overlay. Desktop: ⌘\\ twice.
5. *Link panel.* Click a link that has content (title line), wait until the inspector shows its markdown headings, then do the same for 5 other
   links (on the phone the sheet is closed in between, because it covers the list), then close with Escape.
6. *Search and filters.* Type "async cache" at 120 ms per key; clear with select-all and Backspace; click a tag in the sidebar (on, off), Untagged, Needs
   attention, All links, and the sort button. INP is the worst Event Timing entry of each interaction.
7. *Refetch.* Fire the `visibilitychange` that TanStack Query turns into a refetch (the same fetch a poll runs); read the bytes, the request time and the
   long tasks until the thread is quiet for 1 s.
8. *Console.* Every `console` error and warning and every failed request across all flows, plus one pass through the Browser view (no extension, so the
   connect screen), Activity and Settings.

**Traces.** One Chrome trace per flow and profile (`--traces`, 16 in all), in a separate run so tracing does not disturb the numbers. They are on the branch
`fac-598-evidence` (see [Traces](#traces)). `scripts/perf/analyze-trace.ts` turns a trace into the main-thread breakdown and the hottest functions mapped to `src/` through the
bundle's source map; its output for all 16 is in [analysis/](analysis/).

## Console

| Source | Where | What | Count (one full pass) |
|---|---|---|---:|
| Chrome network log | thumbnails that answer 404 (`img.perf.example/NNNN.jpg`) | `Failed to load resource: the server responded with a status of 404 (Not Found)` | 141 desktop, 143 phone |
| The app | any screen reached | nothing | 0 |

- The 404 lines are not the app's code: Chrome logs one for each dead image, and `LinkRow` already falls back (`onError`, `LinkRow.tsx:120`). They are in
  the table because **they scale with the library**: with 3% dead thumbnails, scrolling a 1,500-row list logged 141. The share in a real library is unknown.
- No `console.error`, `console.warn`, uncaught error, unhandled rejection or failed request came from Linklog on load, scroll, search, filters, the link
  panel, tagging, the sidebar sheet, the Browser view without the extension, Activity or Settings, on either profile. The build under test is the production
  bundle, so React's development warnings (keys, deprecated APIs) are not emitted; FAC-603 needs a development-build pass for those.
- Two third-party requests are on every cold load: `fonts.googleapis.com` (a CSS `@import` at `src/index.css:1`, so the font CSS waits for the app CSS) and
  `fonts.gstatic.com`. The Browser view also calls `api.github.com` (release lookup). All answered 200.

## Causes, ranked

Ranked by how much of the measured time they explain and how many flows they touch. "Evidence" names the trace (on `fac-598-evidence`) and the numbers
in `analysis/`. Self time is the time inside a function itself, from the V8 CPU profile.

### 1. The whole library is one payload that is fetched, parsed and rewritten on every read and write

- `worker/store.ts:30` (`library()`) runs 10 queries and returns every link with its tags, evaluations, lens results, media and hidden URLs, and every
  batch. `worker/routes/links.ts:13` serves it, and every mutation answers with it again (`worker/routes/links.ts:51`, `:66`, `:80`, `:105`, `:113`,
  `:129`, `:145`, `:153`, `:160`; `worker/routes/taxonomy.ts`, `activity.ts`, `browser.ts`). Client: `src/library.ts:37` (poll every 1.8 s while any link is
  processing, `busy()` at `:25`), `:44` (`writeLibrary` replaces the whole cache), which every mutation response goes through (`setLibrary` in `src/App.tsx`).
- Evidence: 4,396 KB decoded and 340 KB compressed per request (rows 1, 3, 7). One refetch costs 417 ms and blocks the thread for 694 ms on desktop; 1,953 ms and
  2,657 ms on the phone profile (`desktop-refetch`, `mobile-refetch`: react-dom reconcile 1,118 ms self of 3,422 ms sampled). A write costs the same: Dismiss
  on one link takes 825 ms to show the new count on desktop, 3,803 ms on the phone profile, with a 340 KB response (`*-mutation`).
- Counts depend on it: they are derived from the full library (`Sidebar.tsx:58`), so they cannot show before the whole payload has arrived and rendered.

### 2. All 1,500 rows are in the DOM, in one commit

- `src/components/LinkList.tsx:100` maps every link to a `LinkRow` (`src/App.tsx:1112` passes `filtered` whole). No windowing, no `content-visibility`. 52,548 nodes, about 35 per row.
- Evidence: first rows at 1,816 / 7,985 ms; a single 831 / 3,049 ms task (`desktop-load-cold`, `mobile-load-cold`); the cold-load profile is react-dom
  1,733 ms and Radix 0.8 s self of 5,819 ms on the phone profile. Scrolling: main-thread JS is idle (41 short long tasks), but rendering is not. On the phone profile a 40 s scroll
  spends 13.8 s in Paint, 13.0 s in PrePaint/Layerize and 3.7 s in Layout (732 layouts), with 31 fps and 412 frames over 33 ms (`mobile-scroll`). Desktop holds 59.6 fps, so scrolling is a phone
  problem. Why layout runs 732 times during a scroll was not pinned down; images arriving lazily in a tree this size are the first suspect.

### 3. Every state change re-renders every row (no memoization, new closures every render)

- `src/components/LinkRow.tsx:41` is a plain function component (not `memo`), and `LinkList.tsx:100-119` and `App.tsx:1112-1155` hand it new arrow functions and
  `picked.includes(link.id)` (`LinkList.tsx:107`) on each render, so memoizing it would not help until those are stable. `query`, `activeId`, `picked`, `menuOpen`
  and `tagIds` live in `App` (`App.tsx:112`), so changing any of them re-renders the whole tree.
- Evidence: search keystrokes are 112 ms median and 296 ms worst on desktop, 392 / 976 ms on the phone profile, with 803 / 4,209 ms of blocking (`*-search`). Clearing
  the search or a filter rebuilds 1,500 rows: 655 ms and 504 to 616 ms on desktop; 2,553 and 2,496 to 2,960 ms on the phone profile (`*-filters`). Opening the inspector sets
  `activeId` in `App`: 600 ms INP on desktop and 2,544 ms on the phone profile, with react-dom at 9.7 s self over the six opens of `mobile-inspector`. Opening the mobile sheet sets `menuOpen`
  (`App.tsx:1011`): 850 ms of react-dom in `mobile-sidebar`.
- Smaller, from reading the code and not separated in a trace: `picked.includes` per row and per toolbar check is O(rows × picked), 2.25 million comparisons on "select all 1,500"
  (`App.tsx:535`, `:1052-1056`, `LinkList.tsx:107`); the effect that prunes `picked` on every library write is O(rows × picked) too (`App.tsx:418-421`); `savedUrls` is rebuilt by
  `flatMap` on each render while the inspector is open (`App.tsx:913`). Select-all was not one of the seven flows.

### 4. Radix primitives on every row

- `LinkRow` mounts a Tooltip per domain button, per metadata badge and per "open link" button (`LinkRow.tsx:143`, `:168`, `:255`), a Checkbox, a DropdownMenu and Slots for each; that is most of the 35 nodes per row.
- Evidence: Radix packages (context, slot, tooltip, presence, popper) are about 0.8 s of the 5.8 s of self time in `mobile-load-cold` and 1.4 s of `mobile-search`; `analysis/*-search.md` lists
  `react-slot`, `react-context` and `react-tooltip` right after react-dom. This is a multiplier on causes 2 and 3 rather than a cause by itself.

### 5. Sonner reads computed style on every `App` render

- `src/App.tsx:1491` renders `<Toaster>` inside `App`, so it re-renders with `App`; `src/components/ui/sonner.tsx:14` does not pass `dir`, so sonner's default argument calls
  `getDocumentDirection()` (`node_modules/sonner/dist/index.mjs:889`, `getComputedStyle(document.documentElement).direction`), which forces a synchronous style recalculation of the whole page.
- Evidence: 250 ms self on desktop and 836 ms on the phone profile in the cold load (`*-load-cold`), the top self-time entry of both; 770 ms across six inspector opens on desktop (`desktop-inspector`). It
  costs little when the DOM is clean (it is not in the top of `desktop-search`) and a lot after a large DOM change, which is when `App` renders. Passing `dir="ltr"` removes the call.

### 6. Opening and closing a sheet invalidates the whole page (mobile)

- The mobile sidebar and the inspector are Radix sheets (`App.tsx:1011`, `:1193`). Opening one sets scroll lock and `aria-hidden` on the app, moves focus, and runs three things that read layout while the 52k-node page is dirty:
  `FadeScroll`'s MutationObserver (`src/components/FadeScroll.tsx:13`, observer at `:21`, used by `Sidebar.tsx:212`) reads `scrollHeight`; Radix Presence reads computed style (`@radix-ui/react-presence` `index.mjs:168`); and `focus()`.
- Evidence (`mobile-sidebar`): 905 ms of style recalculation and 839 ms of layout in one open and close; `FadeScroll.tsx:13` 454 ms self, `focus` 446 ms. Over the filter flow (five sheet opens and closes) `FadeScroll` is 1,212 ms, Radix
  Presence 1,311 ms, `focus` 1,021 ms (`mobile-filters`). On desktop the same calls cost 4 ms, because there is no sheet and the sidebar tree is small.

### 7. The desktop sidebar animates `width`

- `src/App.tsx:963` uses `transition-[width] duration-200`, so each frame of the collapse re-lays out the list next to it. Collapse and expand take about 290 ms with a worst frame of 200 to 217 ms and 2 frames over
  33 ms (`desktop-sidebar`: 823 ms of main-thread time in two toggles, layout 38 ms). Small next to 1 to 6, and FAC-604 owns the animation audit.

### Looked at and ruled out as a main cause

- **Script size and parse:** the bundle evaluates in under 30 ms (`*-load-cold`: script evaluation 6 ms desktop, 25 ms phone). It is 1.03 MB raw; the first load is dominated by rendering, not by loading code.
- **The counts' own computation:** `libraryCounts` (`Sidebar.tsx:58`) is about 33 passes over 1,500 links, at most a few ms (`tag` at `Sidebar.tsx:62` is 5 ms in `desktop-filters`). It grows with library size and tags, but is not why counts are late.
- **`filtered` / `domains` / `tagCounts` memos (`App.tsx:445`, `:509`, `:525`):** 14 ms in `desktop-search`. Cheap now; the cost is what they trigger (cause 3).
- **Markdown rendering in the inspector:** react-markdown is not among the top ten packages by self time of `desktop-inspector` or `mobile-inspector` for documents of 3 to 180 KB.
- **Fonts:** two third-party requests per cold load and a CSS-in-CSS `@import` chain. Plausibly part of the 2.4 s phone FCP, but not isolated here.

## Traces

The 16 traces (8 flows × 2 profiles, 25 MB gzipped) are too large for `main`, so they are on the branch **`fac-598-evidence`** under `fac-598/traces/`, with the source map (`fac-598/app.js.map`) and a README:
<https://github.com/facundoPri/link-log/tree/fac-598-evidence/fac-598>. The branch is not part of the PR and nothing merges it. Open a trace in Chrome DevTools, Performance, Load profile (it accepts
`.json.gz`). Names are `<profile>-<flow>.json.gz`: `load-cold`, `scroll`, `search`, `filters`, `sidebar`, `inspector`, `refetch`, `mutation`. Each is one traced run, with the CPU profiler on.

Two caveats for anyone reading them. `filters`, `sidebar` and `mutation` were recorded again after the first pass because Playwright's accessible-name matching (`getByRole`) had put about 1 to 5 s of its own `getTextAlternativeInternal` into the
first versions; the harness now uses CSS locators there, and the published traces and `data/*-rerun.json` are the clean ones. The other five are from the first pass.

## What this does not cover

- **The owner's console errors.** Nothing from the app reached the console in these flows. What the owner sees in production is not reproducible with fixtures. It may come from third-party thumbnail hosts, the extension, real
  data, or a development build. Their console text (or a HAR) is the input FAC-603 needs.
- **A real phone.** The profile is an M5 throttled 4× with a 1.6 Mbps network. A mid-tier phone has slower memory, GPU and thermal limits, so the true numbers are likely worse; the ratios and the ranking should hold.
- **Production latency.** D1 and the Worker run locally here (`GET /api/library` is about 60 ms), so the network time is the throttled transfer only. Production adds edge latency and D1 round trips to rows 1, 3 and 7.
- **Not driven:** the Browser view with the extension connected, selection (click, shift-click, drag, select all N), bulk actions, keyboard navigation between links, a batch running (polling), and the phone's sort menu. The causes in
  3 that mention them come from reading the code.
- **Warm load** keeps the same HTTP cache rules as production (ETag revalidation), but the app has no persisted query cache, so the library is always downloaded again.

## How to repeat it

Run from the repo root. Each heavy run needs a slot (`docs/agents/heavy-runs.md`): `verify.ts up` takes a free one or exits 75.

```sh
bun install --frozen-lockfile
bun .agents/skills/verify-linklog/scripts/verify.ts up                 # an instance with Demo A and Demo B
bun scripts/seed-perf-library.ts                                       # 1,500 links, tags, lenses, groups (~1 min: 60 documents go through the API)
bun scripts/perf/baseline.ts --profile desktop --runs 3                # -> .cache/perf/<stamp>/desktop.json
bun scripts/perf/baseline.ts --profile mobile  --runs 3                # -> .cache/perf/<stamp>/mobile.json
bun scripts/perf/baseline.ts --profile mobile --runs 0 --traces        # one traced run per flow (--flows to pick)
bun scripts/perf/analyze-trace.ts <trace>.json.gz --map <out>/app.js.map
bun .agents/skills/verify-linklog/scripts/verify.ts down
```

- `seed-perf-library.ts` takes `--links`, `--content`, `--seed`, `--account`, `--run` and `--reset` (see its header). The "dismiss" flow permanently changes 3 to 4 Needs attention links per
  profile, so reseed (`--reset`) before a new pass, and compare an "after" only against a pass on the same seed.
- A full desktop pass takes about 8 minutes, a phone pass about 25, and the traces another 10. Ask for a longer lease with `slots.ts extend`.
- Compare medians of 3. Expect about 5% spread on desktop and up to 30% on the phone's interactions.
- The raw numbers behind the table are in [data/](data/): `*-main.json` is the first pass (load, scroll, search, link panel, refetch are taken from it), `*-rerun.json` the second (filters, sidebar, mutation). Each has all
  runs (`runsData`), the medians, the console entries and the settings of the profile.

## Targets for the fix tickets

The "Target" column is the bar. They follow Google's "good" thresholds where one exists (INP ≤ 200 ms; 60 fps scroll) and, for load, a 3× cut on desktop and a 3× cut on the phone profile: the first rows of the list are
what the user waits for, so they should not depend on the 1,500th. A fix ticket should report its flow's row before and after, with the same seed and profile, and say whether it met its target.
