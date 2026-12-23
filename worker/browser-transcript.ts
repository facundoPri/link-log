import { ADAPTER_MESSAGES } from "./failures";
import { CHOOSE_TRACK, NO_PUBLIC_TRANSCRIPT, youtubeAdapter, youtubeId } from "./adapters/youtube";
import { MAX_JEV_TEXT_CHARS } from "./ai/jev";
import { chargeOrThrow, LIMITS } from "./limits";
import type { Discovered } from "./adapters/types";
import type { BrowserTranscript } from "../src/types";

export const NO_TRANSCRIPT = "No public transcript is available for this video.";
export const OTHER_LANGUAGES = "Transcript only in other languages.";
export const FETCH_FAILED = "The transcript couldn't be fetched from YouTube.";

export const LOOKUPS_LIMITED = `Transcript lookups are limited to ${LIMITS.youtubeTranscriptsPerUser.max} an hour. Try again later.`;
export const transcriptCounter = (userId: string) => `youtube-transcripts:${userId}`;

const TRANSCRIPT_TTL_MS = 7 * 24 * 3600_000;
// A failure is short-lived, so a blocked IP is not hammered and a fixed one is noticed within the hour.
const FAILURE_TTL_MS = 3600_000;
const cacheKey = (videoId: string) => `cache/youtube-transcripts/${videoId}.json`;
/** The adapter's own words for "this video has nothing to read", as opposed to "we could not ask". */
const NOTHING_TO_READ = /^(Transcripts are disabled|No transcripts are available|The video with ID .* no longer available)/;

/** The id of the video a tab shows, or null when its URL is not a YouTube video. */
export const videoOf = (url: string) => {
  try {
    return youtubeId(url);
  } catch {
    return null;
  }
};

/** Library's issues are written for Library ("paste subtitles manually"); Browser has no such actions. */
function reasonsFor(found: Discovered): string[] {
  if (found.text) return [];
  if (found.details.transcript?.reason === "restricted") return [ADAPTER_MESSAGES.transcriptRestricted];
  if (found.details.transcript?.reason === "rate-limited") return [ADAPTER_MESSAGES.transcriptLimited];
  if (found.details.transcript?.reason === "needs-selection" || found.details.issues.includes(CHOOSE_TRACK)) return [OTHER_LANGUAGES];
  const couldNotAsk = found.details.issues.some((issue) => issue !== NO_PUBLIC_TRANSCRIPT && !NOTHING_TO_READ.test(issue));
  return [couldNotAsk ? FETCH_FAILED : NO_TRANSCRIPT];
}

async function fetchTranscript(env: Env, videoId: string): Promise<BrowserTranscript> {
  try {
    const found = await youtubeAdapter.discover!(env, `https://www.youtube.com/watch?v=${videoId}`, { id: "browser", batch_id: "", link_id: "" }, undefined);
    const issues = reasonsFor(found);
    return { videoId, title: found.title, text: found.text, language: found.text ? found.details.transcript?.selectedLanguage ?? null : null, issues };
  } catch {
    return { videoId, title: "YouTube video", text: "", language: null, issues: [FETCH_FAILED] };
  }
}

type Cached = BrowserTranscript & { fetchedAt: number };
const isCached = (value: unknown): value is Cached => {
  const v = value as Cached | null;
  return !!v && typeof v.fetchedAt === "number" && typeof v.text === "string" && Array.isArray(v.issues);
};

/** A transcript still within its lifetime, or null. Storage that fails or holds garbage is a miss, never an error. */
async function cached(env: Env, videoId: string): Promise<BrowserTranscript | null> {
  try {
    const object = await env.CONTENT.get(cacheKey(videoId));
    const entry: unknown = object ? JSON.parse(await object.text()) : null;
    if (!isCached(entry)) return null;
    const { fetchedAt, ...transcript } = entry;
    return Date.now() - fetchedAt < (transcript.text ? TRANSCRIPT_TTL_MS : FAILURE_TTL_MS) ? transcript : null;
  } catch {
    return null;
  }
}

/**
 * A video's transcript through the adapter Library uses, cached in R2 by the public video id alone, so the preview and
 * every evaluation of the video share one fetch. A video that cannot be read is a transcript with a reason. A cache miss
 * is charged to `userId` before YouTube is asked (a hit is free), so one account cannot get the Worker blocked by YouTube:
 * past the quota it throws the 429 `LimitError`.
 */
export async function youtubeTranscript(env: Env, userId: string, videoId: string): Promise<BrowserTranscript> {
  const hit = await cached(env, videoId);
  if (hit) return hit;
  await chargeOrThrow(env.DB, [{ key: transcriptCounter(userId), limit: LIMITS.youtubeTranscriptsPerUser, cost: 1, code: "transcripts" }], LOOKUPS_LIMITED);
  const fresh = await fetchTranscript(env, videoId);
  await env.CONTENT.put(cacheKey(videoId), JSON.stringify({ ...fresh, fetchedAt: Date.now() } satisfies Cached)).catch(() => {});
  return fresh;
}

const TRUNCATED = "\n\n[Transcript truncated for classification]";
/** What Jev reads of a transcript: the beginning, within the same budget as a page's text. */
export const capTranscript = (text: string) =>
  text.length <= MAX_JEV_TEXT_CHARS ? text : text.slice(0, MAX_JEV_TEXT_CHARS - TRUNCATED.length) + TRUNCATED;
