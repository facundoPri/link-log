/**
 * The extension's one start-up, retried after a failure. A rejected init is dropped, so the
 * next caller starts it again instead of every event failing until the worker restarts
 * (FAC-417). Within `minGapMs` of a failure callers get that same failure without a new
 * attempt, so a burst of tab events doesn't hit storage once per event.
 */
export function createStart<T>(init: () => Promise<T>, { now = Date.now, minGapMs = 2000 } = {}) {
  let attempt: Promise<T> | null = null;
  let failure: { error: unknown; at: number } | null = null;
  return {
    get(): Promise<T> {
      if (attempt) return attempt;
      if (failure && now() - failure.at < minGapMs) return Promise.reject(failure.error);
      const current = (attempt = init().catch((error) => {
        attempt = null;
        failure = { error, at: now() };
        throw error;
      }));
      return current;
    },
  };
}
