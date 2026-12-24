import { toast } from "sonner";
import { linkLimitText } from "./lib/link-limit";
import { settingsPath } from "./lib/settings-route";
import { navigate } from "./navigation";

/**
 * When `error` is the hourly limit of links, says so with the way to Usage, and answers true. Any other error is the
 * caller's to show. `id`: the toast that was following the save.
 */
export function toastLinkLimit(error: unknown, counts: { saved: number; left: number }, id?: string) {
  const limit = linkLimitText(error, counts);
  if (!limit) return false;
  toast.error(limit.title, {
    id,
    description: limit.description,
    duration: 12_000,
    action: { label: "See usage", onClick: () => navigate(settingsPath("usage")) },
  });
  return true;
}
