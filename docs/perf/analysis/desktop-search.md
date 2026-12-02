## desktop-search.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 2470 | 2032 | 615 |
| Scripting: function calls | 1747 | 12771 | 454 |
| Scripting: event handlers | 4849 | 1577 | 615 |
| Scripting: timers and frames | 6 | 60 | 2 |
| Rendering: style recalculation | 2 | 36 | 0 |
| Rendering: layout | 174 | 28 | 157 |
| Rendering: pre-paint and layerize | 98 | 174 | 24 |
| Painting | 72 | 55 | 4 |
| Compositing commit | 29 | 41 | 5 |
| Garbage collection | 169 | 41 | 6 |

Long tasks (≥ 50 ms): 11, total blocking 1516 ms. Longest: 615 ms at 3700 ms, 263 ms at 887 ms, 253 ms at 1273 ms, 236 ms at 1 ms, 143 ms at 1648 ms.

CPU profile: 1 profile(s), 2475 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 173 | (garbage collector) |
| 91 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 68 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 62 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 60 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 50 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 45 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 42 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 41 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 41 | D node_modules/react-dom/cjs/react-dom-client.production.js:4078 |
| 36 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 32 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 31 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |
| 29 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |
| 26 | setAttribute |

| Self time by package | ms |
|---|---:|
| react-dom | 717 |
| (browser, GC, native) | 342 |
| src/ (app code) | 93 |
| @radix-ui/react-slot | 91 |
| @radix-ui/react-tooltip | 88 |
| @radix-ui/react-context | 71 |
| lucide-react | 51 |
| @radix-ui/react-presence | 50 |
| react | 48 |
| @radix-ui/react-popper | 29 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 31 | Tv src/components/LinkRow.tsx:41 |
| 22 | (anonymous) src/components/ui/button.tsx:47 |
| 18 | Om src/App.tsx:94 |
| 14 | ah src/components/Sidebar.tsx:83 |
| 14 | (anonymous) src/App.tsx:445 |
| 13 | EX src/lib/overlay.ts:4 |
| 13 | b src/components/SelectionSurface.tsx:181 |
| 13 | (anonymous) src/components/SelectionSurface.tsx:157 |
| 13 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 13 | (anonymous) src/App.tsx:453 |
| 12 | (anonymous) src/App.tsx:487 |
| 9 | tag src/components/Sidebar.tsx:62 |
| 9 | (anonymous) src/components/Sidebar.tsx:213 |
| 9 | _7 src/lib/youtube.ts:14 |
| 8 | N8 src/components/TagChip.tsx:21 |
