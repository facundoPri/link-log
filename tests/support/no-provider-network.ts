// A test that forgets its mock, or restores the real fetch, must not reach TypeSafe: a call costs money and sends
// data out. Loaded before every test file (tests/setup.ts), so "the real fetch" they see is this one. It covers
// the global fetch, which is all the Worker uses, in the processes that preload it (Bun.fetch is read-only).
export const withoutTypeSafe = (real: typeof fetch): typeof fetch =>
  Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { hostname } = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
      if (/(^|\.)typesafe\.ai\.?$/.test(hostname)) throw new Error(`Tests never call TypeSafe (${hostname}). Mock fetch first.`);
      return real(input, init);
    },
    real,
  );
export const guardedFetch = withoutTypeSafe(globalThis.fetch);
globalThis.fetch = guardedFetch;
