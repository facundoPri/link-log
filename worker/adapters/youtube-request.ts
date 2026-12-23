import type { FetchParams } from "youtube-transcript-plus";

type Stage = "watch" | "player" | "captions";
type Cause = "challenge" | "login" | "unplayable" | "rate-limit" | "denied" | "http" | "network" | "timeout"
  | "invalid-watch" | "invalid-player" | "wrong-video" | "empty-captions" | "invalid-captions";

export class CaptionError extends Error {
  cooldown = false;
  constructor(readonly causeCode: Cause) {
    super(causeCode);
  }

  get reason() {
    switch (this.causeCode) {
      case "challenge": case "denied": case "login": case "unplayable": return "restricted";
      case "rate-limit": return "rate-limited";
      default: return "fetch-failed";
    }
  }
}

function retryDelay(value: string | null) {
  if (!value) return 1000;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(1000, delay) : Infinity;
}

// One extra request across the entire lookup. Never shorten a server's cooldown to fit the step.
export function captionRequests() {
  let retried = false;
  return async function request<T>(stage: Stage, params: FetchParams, read: (body: string) => T): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      let response: Response | undefined;
      try {
        const { url, method, headers, body, signal, userAgent, lang } = params;
        response = await fetch(url, {
          method, body, signal,
          headers: { ...(userAgent && { "User-Agent": userAgent }), ...(lang && { "Accept-Language": lang }), ...headers },
        });
        const { status } = response;
        if (response.url && new URL(response.url).pathname.startsWith("/sorry/")) throw new CaptionError("challenge");
        if (status === 429) throw new CaptionError("rate-limit");
        if (status === 401 || status === 403) throw new CaptionError("denied");
        if (!response.ok) throw new CaptionError("http");
        const text = await response.text();
        if (text.includes('class="g-recaptcha"')) throw new CaptionError("challenge");
        return read(text);
      } catch (error) {
        const failure = error instanceof CaptionError ? error : new CaptionError(params.signal?.aborted ? "timeout" : "network");
        const status = response?.status ?? null;
        failure.cooldown = response?.headers.has("Retry-After") ?? false;
        const delay = retryDelay(response?.headers.get("Retry-After") ?? null);
        const transient = failure.causeCode === "http" ? status === 408 || (status !== null && status >= 500)
          : failure.reason !== "restricted" && failure.causeCode !== "wrong-video";
        const retry = transient && !retried && delay <= 10000 && !params.signal?.aborted;
        console.warn(JSON.stringify({ event: "youtube_caption_failure", stage, http_status: status, cause: failure.causeCode,
          attempt, retry_ms: retry ? delay : null }));
        if (!response?.bodyUsed) await response?.body?.cancel().catch(() => {});
        if (!retry) throw failure;
        retried = true;
        await new Promise(resolve => setTimeout(resolve, delay));
        if (params.signal?.aborted) throw new CaptionError("timeout");
      }
    }
  };
}
