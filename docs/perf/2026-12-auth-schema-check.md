# The login library's table check, before and after (FAC-643)

Better Auth compared its tables with the database on every request that reads the session or an API key, because Linklog creates it again for each request. The Worker now skips that comparison (`advanced.database.validateSchema: false` in `worker/auth.ts`) and CI makes it instead.

- **Every measured request makes two fewer database calls, one after the other, and no schema statement.** A signed-out request makes none at all.
- **What it saves in production was not measured.** Locally the database is a file on the same machine. In production each call leaves the Worker, so the saving there is not the one below.

"Before" is `origin/main` at `34fcb19` and "after" is the same code with this change, both on one database with every migration applied.

## Database calls

`scripts/perf/request-round-trips.ts`: the real Worker handler over the tests' database, one account with one tagged link and one lens. The same script ran on both versions.

| Request | Calls | Calls in sequence | Statements | of them, about the schema |
|---|---:|---:|---:|---:|
| `GET /api/library?links=0` | 7 → 5 | 5 → 3 | 35 → 5 | 30 → 0 |
| `GET /api/links` | 10 → 8 | 6 → 4 | 39 → 9 | 30 → 0 |
| `GET /api/counts` | 6 → 4 | 6 → 4 | 37 → 7 | 30 → 0 |
| `GET /api/domains` | 5 → 3 | 5 → 3 | 33 → 3 | 30 → 0 |
| `GET /api/batches?active` | 5 → 3 | 5 → 3 | 33 → 3 | 30 → 0 |
| `GET /api/library`, signed out (401) | 2 → 0 | 2 → 0 | 30 → 0 | 30 → 0 |

## Time on the local runtime

`scripts/perf/session-latency.ts`: each version bundled by Wrangler, in its own workerd, on its own copy of the same database. Requests alternate between the two. Times in ms.

### Cold

The first request to a Worker that is ready, in a new workerd process for each sample. The time workerd takes to start is not included.

| First request after a start, n = 20 | Before p50 | Before p95 | After p50 | After p95 |
|---|---:|---:|---:|---:|
| `GET /api/counts` | 131.8 | 395.2 | 114.9 | 296.2 |
| `GET /api/library`, signed out (401) | 107.5 | 237.7 | 67.7 | 252.2 |

### Warm

After 20 rounds that are not counted.

| Warm request, n = 300 | Before p50 | Before p95 | After p50 | After p95 |
|---|---:|---:|---:|---:|
| `GET /api/library?links=0` | 16.3 | 105.9 | 9.7 | 39.7 |
| `GET /api/links` | 13.7 | 121.7 | 7.6 | 42.3 |
| `GET /api/counts` | 13.5 | 108.0 | 8.5 | 38.6 |
| `GET /api/domains` | 12.7 | 109.6 | 7.4 | 33.5 |
| `GET /api/batches?active` | 13.1 | 85.4 | 7.7 | 32.1 |
| `GET /api/library`, signed out (401) | 8.5 | 82.9 | 2.8 | 25.6 |

## Limits

- **The machine was busy** (load average 49 to 45 on 10 cores), so read the difference between the two columns, not the absolute times. With 20 cold samples, p95 is the second slowest one: it went down on one request and up on the other, so it settles nothing.
- **Synthetic data:** one account with an empty library in the timed runs.
- **No preview measurement.** The PR preview workflow has failed at startup (`startup_failure`) on every recent run, so the ticket's preview comparison is replaced by this local one.
- A cold start here is a new local workerd process, not a cold start on Cloudflare.

## What replaces the check

`tests/auth-schema.test.ts` applies every migration to an empty database and compares columns, types, nullability, defaults, unique and plain indexes, and foreign keys with the tables Better Auth creates from the Worker's own options. That covers more than the check at run time did, which looked only for missing tables, missing columns and required columns that Better Auth never writes. It runs on every PR and before each deploy, and the deploy applies the migrations before the Worker.

One thing changes on a database without the login migrations: a signed-out request now gets its normal 401 instead of a 503. A request with a session cookie still gets a 503, and signing up still fails. The Worker's log no longer names the missing tables and columns, it only says `session_lookup_failed` or `INTERNAL_SERVER_ERROR`: the test above is where that detail is now.
