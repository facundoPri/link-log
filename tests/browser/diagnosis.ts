// What a failed browser check may say about the page, the extension and its storage (FAC-178). The report is an
// artifact people share, so a failure is told with a step, a kind and yes/no or number states, never with what
// a page shows, a tab's address or what the storage holds.

/** Reads one state. Only a boolean or a number is reported. */
export type Probe = () => Promise<unknown>;

/** How the check failed. The error's own text stays out: it can quote a page, a selector's match or an address. */
function kindOf(error: unknown) {
  if (error instanceof Unmet) return "not met";
  const { name, message } = error instanceof Error ? error : { name: "", message: "" };
  if (name === "TimeoutError" || /^Timed out waiting for /.test(message)) return "timed out";
  if (/(?:Target|page|context|browser).{0,40}(?:closed|crashed)/i.test(message)) return "closed";
  return "error";
}

class Unmet extends Error {}

async function read(probe: Probe, budgetMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      // A probe that throws before it returns its promise is an unreadable state too.
      (async () => probe())(),
      new Promise((resolve) => (timer = setTimeout(() => resolve("no answer"), budgetMs))),
    ]);
    if (typeof value === "boolean") return value ? "yes" : "no";
    return typeof value === "number" || value === "no answer" ? String(value) : "unreadable";
  } catch {
    return "unreadable";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a check in named steps. `expect` fails the current step when its condition is false. If the check fails, the
 * probes are read together, each for `stateMs` at most, and the error says the step, the kind and the states. A run
 * still going after `limitMs` fails as timed out: reading the extension's storage has no timeout of its own.
 */
export async function diagnosed<T>(
  run: (step: (name: string) => void, expect: (condition: unknown) => void) => Promise<T>,
  probes: Record<string, Probe>,
  { stateMs = 2_000, limitMs = 150_000 } = {},
): Promise<T> {
  let current = "start";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run((name) => void (current = name), (condition) => {
        if (!condition) throw new Unmet();
      }),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Timed out waiting for the check")), limitMs))),
    ]);
  } catch (error) {
    const states = await Promise.all(Object.entries(probes).map(async ([name, probe]) => `${name}=${await read(probe, stateMs)}`));
    throw new Error(`${kindOf(error)} at "${current}" (${states.join(", ")})`);
  } finally {
    clearTimeout(timer);
  }
}
