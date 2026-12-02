## mobile-scroll.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 31723 | 15902 | 879 |
| Scripting: function calls | 270 | 5532 | 4 |
| Scripting: event handlers | 213 | 2565 | 1 |
| Scripting: timers and frames | 307 | 2189 | 2 |
| Rendering: style recalculation | 7 | 37 | 1 |
| Rendering: layout | 3718 | 732 | 9 |
| Rendering: pre-paint and layerize | 12960 | 3843 | 26 |
| Painting | 13834 | 1574 | 18 |
| Compositing commit | 2674 | 1242 | 18 |
| Garbage collection | 280 | 3 | 146 |

Long tasks (≥ 50 ms): 41, total blocking 1219 ms. Longest: 879 ms at 1 ms, 147 ms at 18540 ms, 125 ms at 27495 ms, 69 ms at 5153 ms, 63 ms at 4002 ms.

CPU profile: 1 profile(s), 32065 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 292 | (garbage collector) |
| 18 | GZ node_modules/react-dom/cjs/react-dom-client.production.js:3223 |
| 8 | Od node_modules/react-dom/cjs/react-dom-client.production.js:7658 |
| 7 | tick |
| 6 | requestAnimationFrame |
| 5 | oP node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs:14 |
| 5 | appendChild |
| 5 | yY node_modules/react-dom/cjs/react-dom-client.production.js:1686 |
| 4 | setAttribute |
| 4 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 4 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 4 | D node_modules/react-dom/cjs/react-dom-client.production.js:4078 |
| 3 | qq node_modules/react-dom/cjs/react-dom-client.production.js:17997 |
| 3 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 2 | (anonymous) node_modules/react-dom/cjs/react-dom-client.production.js:13931 |

| Self time by package | ms |
|---|---:|
| (browser, GC, native) | 318 |
| react-dom | 72 |
| lucide-react | 8 |
| @radix-ui/react-context | 5 |
| src/ (app code) | 5 |
| react | 2 |
| class-variance-authority | 2 |
| @radix-ui/react-presence | 2 |
| tailwind-merge | 2 |
| @radix-ui/react-slot | 1 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 2 | Tv src/components/LinkRow.tsx:41 |
| 2 | (anonymous) src/components/ui/button.tsx:47 |
| 1 | (anonymous) src/browser/useBrowser.ts:98 |
| 1 | T1 src/components/ui/dropdown-menu.tsx:8 |
| 1 | O0 src/components/ui/tooltip.tsx:20 |
| 1 | n5 src/components/ui/checkbox.tsx:8 |
| 1 | (anonymous) src/browser/useBrowser.ts:218 |
| 1 | onError src/components/LinkRow.tsx:120 |
| 1 | E0 src/components/ui/tooltip.tsx:32 |
| 0 | Vx src/browser/bridge.ts:108 |
| 0 | whenReady src/browser/bridge.ts:68 |
| 0 | N8 src/components/TagChip.tsx:21 |
| 0 | _7 src/lib/youtube.ts:14 |
