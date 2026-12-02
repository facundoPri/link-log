## desktop-load-cold.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 1738 | 4941 | 964 |
| Scripting: function calls | 1470 | 5085 | 939 |
| Scripting: script evaluation | 6 | 4 | 3 |
| Scripting: event handlers | 244 | 1739 | 227 |
| Scripting: timers and frames | 2186 | 95 | 963 |
| Rendering: style recalculation | 6 | 33 | 1 |
| Rendering: layout | 285 | 9 | 249 |
| Rendering: pre-paint and layerize | 40 | 140 | 24 |
| Painting | 41 | 32 | 7 |
| Compositing commit | 20 | 29 | 6 |
| Garbage collection | 128 | 38 | 7 |
| Parse HTML | 0 | 3 | 0 |

Long tasks (≥ 50 ms): 4, total blocking 1276 ms. Longest: 964 ms at 910 ms, 231 ms at 3081 ms, 227 ms at 5816 ms, 54 ms at 1880 ms.

CPU profile: 1 profile(s), 1727 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 250 | uP node_modules/sonner/dist/index.mjs:889 |
| 137 | (garbage collector) |
| 33 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 29 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 27 | xU node_modules/react-dom/cjs/react-dom-client.production.js:4627 |
| 24 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 23 | Y src/components/FadeScroll.tsx:13 |
| 23 | YC node_modules/@radix-ui/react-slot/dist/index.mjs:81 |
| 23 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 22 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |
| 21 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 21 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 20 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 19 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 18 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |

| Self time by package | ms |
|---|---:|
| react-dom | 501 |
| sonner | 250 |
| (browser, GC, native) | 212 |
| src/ (app code) | 94 |
| @radix-ui/react-context | 65 |
| @radix-ui/react-slot | 54 |
| react | 49 |
| @radix-ui/react-tooltip | 48 |
| lucide-react | 40 |
| @radix-ui/react-presence | 33 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 24 | Tv src/components/LinkRow.tsx:41 |
| 23 | Y src/components/FadeScroll.tsx:13 |
| 14 | i src/lib/utils.ts:4 |
| 11 | (anonymous) src/components/FadeScroll.tsx:10 |
| 10 | (anonymous) src/components/ui/button.tsx:47 |
| 9 | N8 src/components/TagChip.tsx:21 |
| 8 | ah src/components/Sidebar.tsx:83 |
| 7 | Om src/App.tsx:94 |
| 7 | _7 src/lib/youtube.ts:14 |
| 6 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 6 | E0 src/components/ui/tooltip.tsx:32 |
| 5 | n5 src/components/ui/checkbox.tsx:8 |
| 5 | (anonymous) src/components/Sidebar.tsx:213 |
| 5 | tag src/components/Sidebar.tsx:62 |
| 4 | xN src/lib/tags.ts:8 |
