## mobile-mutation.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 3852 | 793 | 911 |
| Scripting: function calls | 1931 | 184 | 838 |
| Scripting: event handlers | 10 | 50 | 6 |
| Scripting: timers and frames | 1961 | 104 | 843 |
| Rendering: style recalculation | 5 | 7 | 2 |
| Rendering: layout | 38 | 8 | 5 |
| Rendering: pre-paint and layerize | 228 | 49 | 59 |
| Painting | 132 | 16 | 13 |
| Compositing commit | 41 | 14 | 10 |
| Garbage collection | 88 | 13 | 11 |

Long tasks (≥ 50 ms): 10, total blocking 2817 ms. Longest: 911 ms at 0 ms, 843 ms at 3921 ms, 803 ms at 4862 ms, 219 ms at 913 ms, 197 ms at 1585 ms.

CPU profile: 1 profile(s), 3863 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 333 | (anonymous) |
| 113 | _cached |
| 105 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 92 | (garbage collector) |
| 81 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 79 | querySelectorAll |
| 75 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 74 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 70 | query |
| 68 | D node_modules/react-dom/cjs/react-dom-client.production.js:4078 |
| 59 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 49 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 49 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 47 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 45 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |

| Self time by package | ms |
|---|---:|
| (browser, GC, native) | 796 |
| react-dom | 769 |
| @radix-ui/react-slot | 109 |
| @radix-ui/react-tooltip | 101 |
| @radix-ui/react-context | 98 |
| src/ (app code) | 83 |
| lucide-react | 80 |
| @radix-ui/react-presence | 59 |
| react | 58 |
| @radix-ui/react-use-controllable-state | 31 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 39 | Tv src/components/LinkRow.tsx:41 |
| 30 | (anonymous) src/App.tsx:323 |
| 30 | y00 src/library.ts:44 |
| 30 | (anonymous) src/library.ts:51 |
| 18 | (anonymous) src/components/ui/button.tsx:47 |
| 16 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 12 | _7 src/lib/youtube.ts:14 |
| 10 | N8 src/components/TagChip.tsx:21 |
| 8 | Ev src/components/LinkRow.tsx:311 |
| 7 | Om src/App.tsx:94 |
| 7 | EW src/lib/usePaintSelection.ts:18 |
| 6 | h4 src/components/TagChip.tsx:11 |
| 5 | n5 src/components/ui/checkbox.tsx:8 |
| 5 | xN src/lib/tags.ts:8 |
| 4 | (anonymous) src/lib/usePaintSelection.ts:62 |
