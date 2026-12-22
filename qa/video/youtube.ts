// QA-only YouTube: the transcript source Browser and Library read (worker/adapters/youtube.ts) answers locally for two fixture
// videos, and the real adapter answers every other id against the QA fetch, which refuses youtube.com.
import { youtubeAdapter, youtubeId } from "../../worker/adapters/youtube";
import type { Discovered } from "../../worker/adapters/types";

export const QA_VIDEO_WITH_TRANSCRIPT = "QAwithTrans";
export const QA_VIDEO_WITHOUT_TRANSCRIPT = "QAnoTransc1";
export const QA_TRANSCRIPT_LINES = [
  "[0:00] Welcome to the QA fixture video.",
  "[0:07] This transcript comes from the QA Worker, not from YouTube.",
  ...Array.from({ length: 40 }, (_, i) => `[0:${i + 10}] Follow the river to the next bridge.`),
  "[0:50] Thanks for watching.",
];

const answer = (title: string, text: string, issues: string[]): Discovered => ({
  source: "youtube", title, text, media: [],
  details: {
    type: "youtube-video", completeness: text ? "verified" : "unverified", issues,
    transcript: { tracks: [], originalLanguage: "en", selectedLanguage: text ? "en" : null, reason: text ? "original" : "unavailable" },
  },
});

export function installQaYoutube() {
  const real = youtubeAdapter.discover!;
  youtubeAdapter.discover = async (env, url, job, track) => {
    const id = youtubeId(url);
    if (id === QA_VIDEO_WITH_TRANSCRIPT) return answer("QA fixture video", QA_TRANSCRIPT_LINES.join("\n\n"), []);
    if (id === QA_VIDEO_WITHOUT_TRANSCRIPT) return answer("QA fixture video without captions", "", ["No public transcript is available; paste subtitles manually."]);
    return real(env, url, job, track);
  };
}
