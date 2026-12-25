const MAX_LENGTH = 200;
/** An error can carry a whole response body; what it says is at the start. */
const MAX_READ = 2_000;

/** Sentences this code writes itself, in `technical` or in an error. tests/error-detail.test.ts fails when a fixed `technical` is missing. */
const OWN = [
  "Access interstitial redirect", "Access page title", "Redirected to Google's rate limit notice", "The rendered page is a rate limit", "Not requested: the Retry-After the preview got is still running",
  "Unexpected X post redirect", "Unexpected TikTok redirect", "Too many redirects", "Missing destination", "Empty page",
  "Private address", "Private host", "Unsupported port", "Not a public destination",
  "DNS NXDOMAIN", "DNS unavailable", "DNS returned no address records",
  "The post returned no HTML", "The post HTML exceeds the extraction limit", "Rendered post HTML exceeds the extraction limit", "The post redirected without a destination", "Unsafe post redirect", "Too many post redirects", "The extracted content exceeds 2 MB",
  "Attempt ended by the Workflow engine", "Could not stop this job",
  "A previous attempt claimed the call", "An earlier attempt claimed the call", "Another attempt holds this job's Jev call", "The job's runner was abandoned before its call",
  "Fixture Jev window exceeded", "Jev returned an invalid response", "Jev did not answer all questions", "Invalid probability", "Invalid score distribution", "Invalid choice distribution",
];

/** What the platform and the providers are known to say. Each match is made of fixed words and short codes, never of free text. */
const KNOWN = [
  /\b(?:Browser Rendering|TypeSafe) HTTP \d{3}\b(?: code \d{1,5}\b)?/,
  /\bHTTP \d{3}\b/,
  /\bAttempt exceeded \d{1,7} ms\b/,
  /\bJob is (?:queued|waiting|running|done|failed)\b/,
  /\bDNS resolver status \d{1,3}\b/,
  /\bD1_(?:ERROR|EXEC_ERROR|TYPE_ERROR|COLUMN_NOTFOUND)\b/,
  /\bSQLITE_(?:BUSY|CONSTRAINT|ERROR|FULL|TOOBIG|NOMEM|LOCKED|AUTH|MISMATCH|IOERR|CORRUPT)\b/,
  /\b(?:UNIQUE|FOREIGN KEY|NOT NULL|CHECK) constraint failed\b/,
  /\bno such (?:table|column)\b/,
  /\bdatabase is locked\b/,
  /\bD1 DB is overloaded\b/,
  /\bNetwork connection lost\b/,
  /\bstorage operation exceeded timeout\b/,
  /\bstorage caused object to be reset\b/,
  /\breset because its code was updated\b/,
  /\binternal error\b/i,
  /\bservice unavailable\b/i,
  /\btoo many requests\b/i,
  /\breduce your concurrent request rate\b/i,
  /\((?:10001|10002|10043|10054|10058)\)/,
  /\binstance\.(?:not_found|in_finite_state|already_exists|invalid_id)\b/,
  /\bnet::ERR_(?:NAME_NOT_RESOLVED|TIMED_OUT|ABORTED|FAILED|EMPTY_RESPONSE|ADDRESS_UNREACHABLE|TOO_MANY_REDIRECTS|BLOCKED_BY_CLIENT|BLOCKED_BY_RESPONSE|HTTP2_PROTOCOL_ERROR|CERT_[A-Z_]{1,30}|SSL_[A-Z_]{1,30}|CONNECTION_(?:REFUSED|RESET|CLOSED|TIMED_OUT|ABORTED|FAILED))\b/,
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT)\b/,
  /\bfetch failed\b/i,
  /\bNavigation timeout of \d{1,6} ms exceeded\b/,
  /\bforbidden\b/i,
  /\bnot found\b/i,
  /\brate limit exceeded\b/i,
  /\bauthentication error\b/i,
  /\btimed out\b|\btimeout\b/i,
];

const TYPE = /^\w{0,40}(?:Error|Exception)$/;
const typeOf = (name: string) => (TYPE.test(name) ? name : undefined);

/**
 * The `detail` of an error's log line: its type and the known parts of its message. An error can quote a URL, a title,
 * page text or an email, and no filter finds them all, so nothing else is copied: a message with no known part is
 * logged as "unrecognized". Takes the error, or the text of one ("TypeError: fetch failed"). `own` adds sentences the
 * caller knows are ours.
 */
export function errorDetail(error: unknown, own: string[] = []): string {
  const text = (error instanceof Error ? error.message : typeof error === "string" ? error : "").slice(0, MAX_READ);
  // An address can contain any of the known words.
  const words = text.replace(/[a-z][a-z\d+.-]{0,20}:\/\/\S*/gi, " ");
  const type = error instanceof Error ? typeOf(error.name) ?? "Error" : typeOf(/^\w{1,50}(?=:)/.exec(text)?.[0] ?? "");
  const parts = [...[...own, ...OWN].filter((sentence) => words.includes(sentence)), ...KNOWN.flatMap((known) => known.exec(words)?.[0] ?? [])];
  // "HTTP 403" says nothing next to "Browser Rendering HTTP 403".
  const said = parts.filter((part, i) => !parts.some((other, j) => j !== i && other.includes(part) && (other !== part || j < i)));
  return [type, said.join("; ") || "unrecognized"].filter(Boolean).join(": ").slice(0, MAX_LENGTH);
}
