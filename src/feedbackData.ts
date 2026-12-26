// Sending feedback, on the client (FAC-639). Reading it is for the operations web (src/ops/inbox.ts).
import { useQuery } from "@tanstack/react-query";
import { api, apiRead } from "./api";
import type { FeedbackContext, FeedbackKind, PublicText, SentIssue } from "./feedback";

export type ApiError = Error & { status?: number };
export const feedbackOptionsKey = ["feedback", "options"] as const;
/**
 * Which public repository this server can open issues in, or null when it takes no feedback. That is an answer like any
 * other, kept for the session: as an error it would be asked again, and the entries would blink, each time a menu opens.
 */
export const useFeedbackOptions = () =>
  useQuery<{ publicRepo: string | null } | null, ApiError>({
    queryKey: feedbackOptionsKey,
    queryFn: ({ signal }) => apiRead<{ publicRepo: string | null }>("/feedback", signal).catch((error: ApiError) => {
      if (error.status === 404) return null;
      throw error;
    }),
    staleTime: Infinity,
  });
/** Show an entry to feedback unless the server is known not to take it. */
export const useTakesFeedback = () => useFeedbackOptions().data !== null;

export type NewFeedback = { kind: FeedbackKind; message: string; canContact: boolean; sensitive: boolean; context: FeedbackContext; issue?: PublicText & { consent: true } };
export const sendFeedback = (id: string, report: NewFeedback) => api<{ id: string; issue: SentIssue | null }>("/feedback", "POST", { id, ...report });
