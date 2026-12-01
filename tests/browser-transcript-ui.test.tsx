// FAC-258: the Content tab's transcript block and the reasons it shares with the capture's own.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReadNotice, TranscriptBlock, transcriptIssues } from "../src/components/browser/BrowserTabContent";
import { transcriptVideoId } from "../src/lib/youtube";

const html = (node: React.ReactNode) => renderToStaticMarkup(node);

describe("the transcript block", () => {
  test("shows a skeleton while the transcript is fetched", () => {
    expect(html(<TranscriptBlock loading text="" />)).toContain('aria-label="Reading transcript"');
  });

  test("shows the transcript once it arrives", () => {
    const out = html(<TranscriptBlock loading={false} text="[0:00] hello there" />);
    expect(out).toContain("Transcript");
    expect(out).toContain("[0:00] hello there");
    expect(out).not.toContain("Reading transcript");
  });

  test("renders nothing when there is no transcript: the reason is in the reasons box", () => {
    expect(html(<TranscriptBlock loading={false} text="" />)).toBe("");
  });
});

describe("the reasons box", () => {
  const capture = (completeness: "complete" | "partial", reasons: string[]) => ({ completeness, reasons });

  test("a complete capture with no transcript issue shows nothing", () => {
    expect(html(<ReadNotice capture={capture("complete", [])} issues={[]} />)).toBe("");
  });

  test("a complete capture shows the transcript's reason instead of leaving a silent gap", () => {
    const out = html(<ReadNotice capture={capture("complete", [])} issues={["No public transcript is available for this video."]} />);
    expect(out).toContain("Transcript unavailable");
    expect(out).toContain("No public transcript is available for this video.");
    expect(out).not.toContain("Read partially");
  });

  test("a partial capture keeps its reasons, minus the generic one, and adds the transcript's", () => {
    const out = html(<ReadNotice capture={capture("partial", ["Only content already loaded was read.", "The page is still loading."])} issues={["The transcript couldn't be fetched from YouTube."]} />);
    expect(out).toContain("Read partially");
    expect(out).toContain("The page is still loading.");
    expect(out).toContain("The transcript couldn&#x27;t be fetched from YouTube.");
    expect(out).not.toContain("Only content already loaded");
  });
});

describe("the video a tab shows", () => {
  test("is the 11-character id the server accepts", () => {
    expect(transcriptVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3")).toBe("dQw4w9WgXcQ");
    expect(transcriptVideoId("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  test("is null for other sites, other pages and ids the server would refuse", () => {
    expect(transcriptVideoId("https://example.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(transcriptVideoId("https://www.youtube.com/")).toBeNull();
    expect(transcriptVideoId("https://www.youtube.com/watch?v=short")).toBeNull();
  });
});

describe("the reasons a transcript read gives", () => {
  test("a refused read (the server's 429) shows the server's words as a reason", () => {
    expect(transcriptIssues({ isError: true, error: new Error("Transcript lookups are limited to 60 an hour. Try again later."), data: undefined })).toEqual([
      "Transcript lookups are limited to 60 an hour. Try again later.",
    ]);
  });

  test("a read that failed without a message still ends with a reason", () => {
    expect(transcriptIssues({ isError: true, error: null, data: undefined })).toEqual(["The transcript couldn't be loaded from Linklog."]);
  });

  test("a read that worked gives the transcript's own reasons, and none while it is pending", () => {
    expect(transcriptIssues({ isError: false, error: null, data: { issues: ["No public transcript is available for this video."] } })).toEqual(["No public transcript is available for this video."]);
    expect(transcriptIssues({ isError: false, error: null, data: undefined })).toEqual([]);
  });
});
