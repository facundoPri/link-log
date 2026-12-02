// A cached library list as the page holds it (FAC-599 infinite scroll): pages of rows under a list key.
import type { QueryClient } from "@tanstack/react-query";
import { listDefaults, listKey, listLinks, listsKey, listTotal, type ListData, type ListKey, type ListPage, type Next } from "../../src/linkList";
import type { Link } from "../../src/types";

export const allLinks: ListKey = { q: "", tags: [], domains: [], context: "any", view: "all", asc: false, lens: null };

/** Pages of `size` rows; `more` says pages follow the last one (a cursor), and `total` is the count on the first page. */
export function pages(links: Link[], { size = 50, more = false, total }: { size?: number; more?: boolean; total?: number } = {}): ListData {
  const out: ListPage[] = [];
  for (let i = 0; i < Math.max(links.length, 1); i += size) out.push({ links: links.slice(i, i + size), next: null, total: null });
  out.forEach((p, i) => (p.next = i < out.length - 1 || more ? `cursor-${i + 1}` : null));
  out[0]!.total = total ?? links.length;
  return { pages: out, pageParams: out.map((_, i) => (i ? (`cursor-${i}` as Next) : null)) };
}

/** Seeds a list as the page's client holds it (its defaults included: rows shared by id). */
export function seedList(client: QueryClient, links: Link[], key: ListKey = allLinks, opts: Parameters<typeof pages>[1] = {}) {
  client.setQueryDefaults(listsKey, listDefaults);
  client.setQueryData(listKey(key), pages(links, opts));
}

export const listed = (client: QueryClient, key: ListKey = allLinks) => listLinks(client.getQueryData<ListData>(listKey(key)));
export const totalOf = (client: QueryClient, key: ListKey = allLinks) => listTotal(client.getQueryData<ListData>(listKey(key)));
