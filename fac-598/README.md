# FAC-598 performance baseline: traces

Chrome traces (`*.json.gz`) recorded by `scripts/perf/baseline.ts --traces` on `main` at 56667b4, with the seeded
1,500-link library. Open one in Chrome DevTools > Performance > Load profile (DevTools reads `.json.gz` directly; or
`gunzip` it first). `app.js.map` is the bundle's source map: `bun scripts/perf/analyze-trace.ts <trace> --map app.js.map`
prints the summary that `docs/perf/analysis/` holds. The report is `docs/perf/2026-12-baseline.md` on the PR branch.
