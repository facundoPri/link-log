// The seal every test runs behind (tests/setup.ts): a test that forgets its mock can't reach a paid provider.
import { expect, test } from "bun:test";
import { guardedFetch, withoutPaidProviders } from "./support/no-provider-network";

const reached: string[] = [];
const sealed = withoutPaidProviders((async (input: string | URL | Request) => {
  reached.push(input instanceof Request ? input.url : String(input));
  return new Response("real");
}) as typeof fetch);

for (const url of ["https://api.typesafe.ai/v1/systemone", "https://creem.io/", "https://api.creem.io/v1/checkouts", "https://test-api.creem.io/v1/checkouts", "https://TEST-API.creem.io./v1/checkouts"])
  test(`refuses ${url}, as a string, a URL and a Request`, async () => {
    for (const input of [url, new URL(url), new Request(url)]) await expect(sealed(input)).rejects.toThrow("Tests never call");
    expect(reached).toEqual([]);
  });

test("lets any other host through to the fetch it wraps, one whose name only ends alike included", async () => {
  for (const url of ["https://example.com/", "https://notcreem.io/"]) expect(await (await sealed(url)).text()).toBe("real");
});

test("it is the fetch a test file starts with", () => expect(globalThis.fetch).toBe(guardedFetch));
