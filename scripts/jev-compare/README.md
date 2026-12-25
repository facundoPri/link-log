# Jev: processing regions and the move from 1.13 to 1.16 (FAC-641)

Written 2026-12-25. Nothing here changes production: it still uses `api.typesafe.ai` and `jev-1.13.0`.

## What TypeSafe announced

Source: [the Jev 1.16 announcement](https://typesafe.ai/blog/jev-1-16), read on 2026-12-25. Its page shows December 16, 2026 as the date and its metadata December 24. The API documentation did not load that day, so nothing below comes from it.

| Topic | What it says |
| --- | --- |
| Global endpoint, `api.typesafe.ai` | It will also process in the EU and Asia Pacific, in addition to the US, in mid-January 2027 and not before January 16. TypeSafe will confirm the timeline in the new year. |
| US-only endpoint, `api.us.typesafe.ai` | Live now. Processing stays in the US for a 10% premium on token costs. |
| `jev-1.16.0` | A guaranteed lifespan of 24 months. Better in almost every use, except those with thresholds highly tuned for an older model. 50% off until the end of 2026. |
| 1.13 and 1.14 | Deprecation notices expected "in the next month". There is no shutdown date yet. |

It gives no latency figures, no regular price for 1.16, no EU or Asia Pacific endpoint, and no countries.

## The owner's decision

On 2026-12-25 the owner chose Global: keep today's global endpoint and today's model as the defaults. The alternative was the US-only endpoint, which would have left the policy as it was, for 10% more per token.

- The privacy policy names the three regions and says that the EU and Asia Pacific come no earlier than January 16, 2027. The sign-up consent no longer names only the United States: it covers providers outside Argentina and links to the policy.
- When TypeSafe confirms the change, update the policy to say it happened. Until then its text stays correct.
- `JEV_REGION=us` is ready if the owner changes their mind. It is not set anywhere.

## Configuration

| Variable | Values | Default |
| --- | --- | --- |
| `JEV_REGION` | `global`, `us` | `global` |
| `JEV_MODEL` | a TypeSafe model, such as `jev-1.16.0` | `jev-1.13.0` |

No variable takes a URL. `us` works only with `JEV_PROVIDER=typesafe`. A region that is unknown, or that the provider cannot honour, makes the API answer 503, and a job already in the queue fails before it sends anything or records a cost. With `us`, Usage adds the 10% to each call's estimate.

Before using `us`, confirm with one approved call that the host takes the same path (`/v1/systemone`) and the same key: the announcement gives only the host.

## Comparing 1.13 and 1.16

This folder compares both models on 20 invented documents, 4 tags and 4 lenses (yes/no, choice, score, multiple): 100 calls per model. It builds the questions and cuts the text with production's own functions. It never calls TypeSafe and reads no key.

```sh
bun scripts/jev-compare/run.ts                    # simulated answers, --scenario same | lower | worse | perfect
bun scripts/jev-compare/run.ts --requests         # the 200 requests a paid run would send
bun scripts/jev-compare/run.ts --answers run.json # recorded answers
```

It reports precision, recall and F1 at today's thresholds, the best single threshold for each group, p50 and p95 latency, input tokens, and every tag or lens answer that changes.

**The simulated answers are invented.** They show that the comparison tells apart a model that needs new thresholds (`lower`) from one that is wrong more often (`worse`). They say nothing about 1.13 or 1.16.

| | Status |
| --- | --- |
| Quality, best thresholds, changed decisions | Pending measurement |
| Latency | Pending measurement |
| Token counts | Pending measurement |
| Regular price of 1.16 | Pending confirmation from TypeSafe |

To measure, someone has to send the 200 requests, with the owner's approval of the cost. Their size is about 105,000 input tokens at 4 characters per token, less than one US cent at 1.13's list price. Save the answers in this shape:

```json
{
  "measured_at": "2027-01-05",
  "runs": [
    { "model": "jev-1.13.0", "calls": { "bread/autotag": { "answers": {}, "latency_ms": 0, "input_tokens": 0 } } },
    { "model": "jev-1.16.0", "calls": {} }
  ]
}
```

`answers` is the response's `answers` object. A recording with a missing case, an invalid answer or another model is refused. Twenty documents are enough to notice a threshold that moved, not to certify quality.

## Switching, and going back

1. Compare with recorded answers. If the best threshold moves, decide first what happens to the thresholds users already chose: they are stored with each tag and lens.
2. Confirm the regular price of 1.16. If it is not $0.042 per million input tokens, `priceUsage` needs a price per model.
3. Set `"JEV_MODEL": "jev-1.16.0"` in `wrangler.jsonc` under `env.production.vars`, in its own PR.
4. To go back, remove `JEV_MODEL`. New jobs use 1.13 as soon as the deploy ends.

Going back does not touch stored answers. Each tag evaluation and lens result keeps the model that produced it. Undoing a changed decision takes a new, billed run; the comparison counts how many.

Going back stops being possible when TypeSafe turns 1.13 off. No date is confirmed, so watch for the deprecation notice.
