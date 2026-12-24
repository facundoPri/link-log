// Feedback on the client (FAC-639): the one helper per server read and mutation.
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { api, apiRead } from "./api";
import type { FeedbackContext, FeedbackItem, FeedbackKind, FeedbackStatus, PublicText, SentIssue } from "./feedback";

export type ApiError = Error & { status?: number };
export const feedbackOptionsKey = ["feedback", "options"] as const;
/** Whether this server takes feedback (a 404 says it doesn't) and which public repository it can open issues in. */
export const useFeedbackOptions = () =>
  useQuery<{ publicRepo: string | null }, ApiError>({
    queryKey: feedbackOptionsKey,
    queryFn: ({ signal }) => apiRead<{ publicRepo: string | null }>("/feedback", signal),
    staleTime: Infinity,
    retry: (failures, error) => error.status !== 404 && failures < 2,
  });
/** Show an entry to feedback unless the server is known not to take it. */
export const useTakesFeedback = () => useFeedbackOptions().error?.status !== 404;

export type NewFeedback = { kind: FeedbackKind; message: string; canContact: boolean; sensitive: boolean; context: FeedbackContext; issue?: PublicText & { consent: true } };
export const sendFeedback = (id: string, report: NewFeedback) => api<{ id: string; issue: SentIssue | null }>("/feedback", "POST", { id, ...report });

type Page = { items: FeedbackItem[]; next: string | null };
const inboxKey = ["admin", "feedback"] as const;
export const useFeedbackInbox = (status: FeedbackStatus | "all") =>
  useInfiniteQuery({
    queryKey: [...inboxKey, status],
    queryFn: ({ signal, pageParam }) => {
      const query = new URLSearchParams({ ...(status !== "all" && { status }), ...(pageParam && { cursor: pageParam }) });
      return apiRead<Page>(`/admin/feedback?${query}`, signal);
    },
    initialPageParam: "",
    getNextPageParam: (page) => page.next,
  });

/** Changes a report or publishes it, and shows the answer in every list that holds it. The row stays where it is until the list is read again. */
export function useWriteReport() {
  const client = useQueryClient();
  const write = async (send: Promise<FeedbackItem>) => {
    const item = await send;
    await client.cancelQueries({ queryKey: inboxKey });
    client.setQueriesData<InfiniteData<Page>>({ queryKey: inboxKey }, (data) => data && { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.map((i) => (i.id === item.id ? item : i)) })) });
    // Other filters may now miss the report or hold it wrongly: they are read again when opened.
    void client.invalidateQueries({ queryKey: inboxKey, refetchType: "none" });
    return item;
  };
  return {
    update: (id: string, change: { status?: FeedbackStatus; note?: string; sensitive?: boolean }) => write(api<FeedbackItem>(`/admin/feedback/${id}`, "PATCH", change)),
    publish: (id: string, text: PublicText) => write(api<FeedbackItem>(`/admin/feedback/${id}/issue`, "POST", { ...text, consent: true })),
    refresh: () => client.invalidateQueries({ queryKey: inboxKey }),
  };
}
