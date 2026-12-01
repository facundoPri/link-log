import type { Batch, Lens } from "../types";

type Config = { lens?: Lens; destinations?: Record<string, string> };

/**
 * The lens an Activity row reads its verdicts with. An autogroup run asks Jev with opaque option keys
 * (`g0`…, `other`) and then stores each answer under the page's group key (`p:<id>`, `g:<id>`, `none`),
 * so the run's lens is re-keyed the same way and keeps the group names it had at run time.
 */
export function activityLens(batch: Pick<Batch, "kind" | "config">): Lens | undefined {
  let config: Config;
  try {
    config = JSON.parse(batch.config) as Config;
  } catch {
    return undefined;
  }
  const { lens, destinations } = config;
  if (!lens || batch.kind !== "browser-autogroup" || !destinations) return lens;
  return { ...lens, options: lens.options.map((o) => ({ ...o, key: destinations[o.key] ?? o.key })) };
}
