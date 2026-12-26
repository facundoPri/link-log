// The feedback inbox on the client (FAC-639): the one helper per read and mutation.
import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { FeedbackItem, FeedbackStatus, PublicText } from "../feedback";
import { ops } from "./api";

type Page = { items: FeedbackItem[]; next: string | null };
const inboxKey = ["feedback"] as const;
export const useFeedbackInbox = (status: FeedbackStatus | "all") =>
  useInfiniteQuery({
    queryKey: [...inboxKey, status],
    queryFn: ({ signal, pageParam }) => {
      const query = new URLSearchParams({ ...(status !== "all" && { status }), ...(pageParam && { cursor: pageParam }) });
      return ops<Page>(`/feedback?${query}`, { signal });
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
    update: (id: string, change: { status?: FeedbackStatus; note?: string; sensitive?: boolean }) => write(ops<FeedbackItem>(`/feedback/${id}`, { method: "PATCH", body: change })),
    publish: (id: string, text: PublicText) => write(ops<FeedbackItem>(`/feedback/${id}/issue`, { method: "POST", body: { ...text, consent: true } })),
    refresh: () => client.invalidateQueries({ queryKey: inboxKey }),
  };
}
