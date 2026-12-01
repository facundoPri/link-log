/**
 * The extension's one start-up, retried after a failure. A rejected init is dropped, so the
 * next caller starts it again instead of every event failing until the worker restarts
 * (FAC-417). Within `minGapMs` of a failure callers get that same failure without a new
 * attempt, so a burst of tab events doesn't hit storage once per event.
 */
export function createStart<T>(init: () => Promise<T>, { now = Date.now, minGapMs = 2000 } = {}) {
  let attempt: Promise<T> | null = null;
  let failure: { error: unknown; at: number } | null = null;
  let done = false;
  return {
    /** Where the start is, without starting it (status must not read tabs). */
    state(): "idle" | "starting" | "done" | "failed" {
      return done ? "done" : attempt ? "starting" : failure ? "failed" : "idle";
    },
    get(): Promise<T> {
      if (attempt) return attempt;
      if (failure && now() - failure.at < minGapMs) return Promise.reject(failure.error);
      const current = (attempt = init().then(
        (value) => ((done = true), (failure = null), value),
        (error) => {
          attempt = null;
          failure = { error, at: now() };
          throw error;
        },
      ));
      return current;
    },
  };
}
