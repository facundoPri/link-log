import { toast } from "sonner";
import { linkLimitText, planLimitText, type LimitCounts } from "./lib/link-limit";
import { settingsPath } from "./lib/settings-route";
import { navigate } from "./navigation";

function toastLimit(limit: { title: string; description: string } | null, id?: string) {
  if (!limit) return false;
  toast.error(limit.title, {
    id,
    description: limit.description,
    duration: 12_000,
    action: { label: "See usage", onClick: () => navigate(settingsPath("usage")) },
  });
  return true;
}

/**
 * When `error` is the hourly limit of links or a plan's limit, says so with the way to Usage, and answers true. Any
 * other error is the caller's to show. `id`: the toast that was following the save.
 */
export const toastLinkLimit = (error: unknown, counts: LimitCounts, id?: string) => toastLimit(linkLimitText(error, counts) ?? planLimitText(error, counts), id);

/** Shows why an action failed, with the way to Usage when a plan's limit refused it. */
export function toastError(error: unknown) {
  if (!toastLimit(planLimitText(error))) toast.error((error as Error).message);
}
