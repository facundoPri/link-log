## mobile-load-cold.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 5826 | 10289 | 3052 |
| Scripting: function calls | 4849 | 5085 | 3005 |
| Scripting: script evaluation | 25 | 4 | 13 |
| Scripting: event handlers | 921 | 1765 | 860 |
| Scripting: timers and frames | 6996 | 121 | 3048 |
| Rendering: style recalculation | 14 | 38 | 3 |
| Rendering: layout | 942 | 9 | 834 |
| Rendering: pre-paint and layerize | 173 | 121 | 92 |
| Painting | 104 | 33 | 11 |
| Compositing commit | 70 | 36 | 14 |
| Garbage collection | 170 | 36 | 15 |
| Parse HTML | 1 | 4 | 1 |

Long tasks (≥ 50 ms): 8, total blocking 4808 ms. Longest: 3052 ms at 4599 ms, 860 ms at 11475 ms, 817 ms at 8037 ms, 217 ms at 7682 ms, 103 ms at 10984 ms.

CPU profile: 1 profile(s), 5819 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 836 | uP node_modules/sonner/dist/index.mjs:889 |
| 197 | (garbage collector) |
| 118 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 117 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 104 | xU node_modules/react-dom/cjs/react-dom-client.production.js:4627 |
| 90 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 87 | YC node_modules/@radix-ui/react-slot/dist/index.mjs:81 |
| 85 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |
| 85 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 78 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 74 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 73 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |
| 69 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 69 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 64 | oP node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs:14 |

| Self time by package | ms |
|---|---:|
| react-dom | 1733 |
| sonner | 838 |
| (browser, GC, native) | 495 |
| @radix-ui/react-context | 262 |
| src/ (app code) | 239 |
| @radix-ui/react-slot | 184 |
| react | 171 |
| @radix-ui/react-tooltip | 171 |
| lucide-react | 125 |
| @radix-ui/react-presence | 118 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 90 | Tv src/components/LinkRow.tsx:41 |
| 55 | i src/lib/utils.ts:4 |
| 45 | (anonymous) src/components/ui/button.tsx:47 |
| 30 | Om src/App.tsx:94 |
| 27 | N8 src/components/TagChip.tsx:21 |
| 25 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 23 | _7 src/lib/youtube.ts:14 |
| 16 | E0 src/components/ui/tooltip.tsx:32 |
| 14 | n5 src/components/ui/checkbox.tsx:8 |
| 11 | xN src/lib/tags.ts:8 |
| 11 | Ev src/components/LinkRow.tsx:311 |
| 10 | EW src/lib/usePaintSelection.ts:18 |
| 10 | EX src/lib/overlay.ts:4 |
| 10 | (anonymous) src/components/SelectionSurface.tsx:157 |
| 10 | b src/components/SelectionSurface.tsx:181 |
