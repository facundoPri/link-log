import { scanUrls } from "../src/url";
import { addLinks } from "./links";
import { badRequest, type Principal } from "./http/context";

export const MAX_URLS = 100;
// Only an abuse bound on the strings array (the body size is capped separately): the real limit is
// MAX_URLS after extraction, so 50 strings holding 100 URLs must pass.
const MAX_STRINGS = 1000;
// A URL longer than 4096 characters is refused anyway; this bounds the text scanned per string.
export const MAX_STRING_LENGTH = 8192;
// Normalizing a URL costs time, and repeats collapse only after that, so the URL candidates (every
// http(s) match, valid or not, and a lone bare token) across all strings are counted before the 100
// distinct limit can apply.
const MAX_FOUND = 1000;
export const NO_LINK = "No valid http or https link found.";

type Submitted = {
  results: { input: string; url: string; id: string; status: "created" | "duplicate" }[];
  rejected: { input: string; error: string }[];
  batchId?: string;
};

/**
 * What an API key sends, over the upload API or MCP: a thin adapter over the add-links service.
 * The owner and the batch source come from the verified key only. Each string is scanned for http(s)
 * URLs; repeats across the request collapse into one result and strings without a valid URL are
 * listed in `rejected`. More than 100 after extraction, or more than 1000 URL candidates counting
 * repeats and invalid ones, throws a 400. With no valid URL at all, `results` is empty and nothing was saved.
 */
export async function submitUrls(env: Env, key: Extract<Principal, { kind: "apiKey" }>, urls: unknown, options: { ocr?: boolean } = {}): Promise<Submitted> {
  if (!Array.isArray(urls) || !urls.length || urls.length > MAX_STRINGS || urls.some((u) => typeof u !== "string"))
    throw badRequest(`Send \`urls\`: 1 to ${MAX_STRINGS} strings.`);
  if ((urls as string[]).some((u) => u.length > MAX_STRING_LENGTH)) throw badRequest(`Each string can be at most ${MAX_STRING_LENGTH} characters.`);
  const accepted = new Map<string, string>();
  const rejected: { input: string; error: string }[] = [];
  const budget = { left: MAX_FOUND };
  for (const input of urls as string[]) {
    const { urls: found, reason, overBudget } = scanUrls(input, budget);
    if (overBudget) throw badRequest(`Send at most ${MAX_FOUND} URL candidates per request, repeats and invalid ones included.`);
    if (!found.length) rejected.push({ input, error: reason ?? NO_LINK });
    for (const url of found) if (!accepted.has(url)) accepted.set(url, input);
    if (accepted.size > MAX_URLS) throw badRequest(`Send at most ${MAX_URLS} links per request.`);
  }
  if (!accepted.size) return { results: [], rejected };
  const saved = await addLinks(env, key.userId, [...accepted.keys()], {
    ...options,
    source: { source: "api", apiKeyId: key.keyId, apiKeyName: key.keyName },
  });
  const inputs = [...accepted.values()];
  const results: Submitted["results"] = [];
  let batchId: string | undefined;
  for (const [i, r] of saved.entries()) {
    // Defensive: scanUrls only yields normalized URLs, but addLinks' result type includes errors.
    if ("error" in r) {
      rejected.push({ input: inputs[i]!, error: r.error });
      continue;
    }
    batchId ??= r.batchId;
    results.push({ input: inputs[i]!, url: r.input, id: r.id, status: r.created ? "created" : "duplicate" });
  }
  return { results, rejected, ...(batchId ? { batchId } : {}) };
}
