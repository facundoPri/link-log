// No automated run may reach TypeSafe, even when a test forgets its mock or restores the real fetch: a call costs
// money and sends data out. Loaded before every test file (tests/setup.ts), so "the real fetch" they see is this one.
const real = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (/(^|\.)typesafe\.ai$/.test(hostname)) throw new Error(`Tests never call TypeSafe (${hostname}). Mock fetch first.`);
    return real(input, init);
  },
  real,
);
