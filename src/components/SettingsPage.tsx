import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Copy, KeyRound, Loader2, Lock, LogOut } from "lucide-react";
import { toast } from "sonner";
import { apiKeysRead, apiRead, cancelSlackImport, disconnectSlack, saveSlackChannels, startSlackImport } from "../api";
import { announceUnauthorized, authClient } from "../auth-client";
import { useInvalidateUsage, useSettings, useShowCosts, useUsageSummary, useWriteSettings } from "../entities";
import { importRowState, importsPollInterval, nextSelection, runDisconnect, showSlackOutcome } from "../lib/slack-settings";
import { relativeTime } from "../lib/time";
import { featureCost, featureUnits, minutesUntil } from "../lib/usage-format";
import { uploadCurl } from "../lib/upload-curl";
import { LoadSettings } from "./browser/LoadSettings";
import type { ApiKey, QuotaUsage, SlackChannel, SlackConnection, SlackImport, Usage } from "../types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Toaster } from "@/components/ui/sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const day = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

// Keys are managed through the API key plugin's own routes (/api/auth/api-key/*), by Better Auth's client.
type PluginKey = { id: string; name: string | null; start: string | null; enabled: boolean; createdAt: Date | string; lastRequest: Date | string | null };
const keyView = (k: PluginKey): ApiKey => ({
  id: k.id,
  name: k.name ?? "",
  prefix: k.start ?? "",
  createdAt: new Date(k.createdAt).toISOString(),
  lastUsedAt: k.lastRequest ? new Date(k.lastRequest).toISOString() : null,
  status: k.enabled ? "active" : "revoked",
});
/** The client's `{ data, error }` answer as a value, or an Error with the server's message. */
async function unwrap<T>(answer: Promise<{ data: T | null; error: { message?: string; status: number } | null }>) {
  const { data, error } = await answer;
  if (error?.status === 401) announceUnauthorized();
  if (error || !data) throw new Error(error?.message || "Something went wrong.");
  return data;
}
const listKeys = async ({ signal }: { signal: AbortSignal }) =>
  (await unwrap(apiKeysRead(signal))).apiKeys.map(keyView).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

const apiKeysKey = ["api-keys"] as const;
const useApiKeys = () => useQuery({ queryKey: apiKeysKey, queryFn: listKeys });
/** Writes a key list a mutation produced. An in-flight list request is cancelled first, so an older answer can't overwrite it. */
function useWriteApiKeys() {
  const client = useQueryClient();
  return (update: (list: ApiKey[]) => ApiKey[]) => {
    void client.cancelQueries({ queryKey: apiKeysKey });
    client.setQueryData<ApiKey[]>(apiKeysKey, (list) => update(list ?? []));
  };
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      <div className="rounded-lg border bg-card">{children}</div>
    </section>
  );
}

/** Settings: the account basics, this browser's extension settings, usage and the owner's API keys. */
export function SettingsPage({ account, onSignOut, onBack }: { account: { email: string }; onSignOut: () => void; onBack: () => void }) {
  const usage = useUsageSummary();
  const showCosts = useShowCosts();
  // Shared: the key list manages the keys and Usage names the same keys, so its rows can tell them apart.
  const keys = useApiKeys();
  return (
    <div className="min-h-dvh bg-background">
      <div className="mx-auto flex max-w-2xl flex-col gap-8 px-4 py-6 md:py-10">
        <header className="flex items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label="Back to library" onClick={onBack}>
            <ArrowLeft />
          </Button>
          <h1 className="text-lg font-semibold">Settings</h1>
        </header>
        <Section title="Account">
          <div className="flex items-center justify-between gap-3 p-4">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">Email</div>
              <div className="truncate text-sm">{account.email}</div>
            </div>
            <Button variant="outline" onClick={onSignOut}>
              <LogOut />
              Sign out
            </Button>
          </div>
        </Section>
        <Section title="Browser" description="Settings for the Browser view and the Linklog extension in this browser.">
          <LoadSettings />
        </Section>
        <UsageSection usage={usage.data ?? null} error={usage.data ? "" : (usage.error?.message ?? "")} keys={keys.data ?? null} showCosts={showCosts} />
        <ApiKeys keys={keys.data ?? null} loadError={keys.data ? "" : (keys.error?.message ?? "")} monthly={usage.data ? Object.fromEntries(usage.data.month.apiKeys.map((k) => [k.id, k.links])) : null} />
        <SlackSection />
      </div>
      <Toaster position="bottom-right" />
    </div>
  );
}

const monthName = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });

/** The one cap: links saved this hour, shared by the web and every API key. */
function LinksWindow({ quota }: { quota: QuotaUsage }) {
  const minutes = minutesUntil(quota.resetsAt);
  return (
    <div className="flex items-baseline justify-between gap-3 p-4">
      <span className="text-sm font-medium">Links saved this hour</span>
      <span className="text-right text-sm tabular-nums">
        {quota.used} / {quota.max}
        <span className="text-muted-foreground"> · resets in {minutes} min</span>
      </span>
    </div>
  );
}

/**
 * What each feature used this month. Nothing here is capped. Money shows only with "Show costs" on, and only the AI
 * cost: rendering and OCR have no amount (a dash), and the total is the AI cost.
 */
export function FeatureTable({ month, showCosts }: { month: Usage["month"]; showCosts: boolean }) {
  const total = featureCost(month.total);
  return (
    <table aria-label="Usage by feature" className="mt-2 w-full text-sm">
      <thead className="text-left text-xs text-muted-foreground">
        <tr>
          <th scope="col" className="pb-1 font-normal">Feature</th>
          <th scope="col" className="pb-1 text-right font-normal">Runs</th>
          <th scope="col" className="hidden pb-1 pl-3 text-right font-normal sm:table-cell">Units</th>
          {showCosts && <th scope="col" className="pb-1 pl-3 text-right font-normal">Est. cost</th>}
        </tr>
      </thead>
      <tbody className="divide-y">
        {month.features.map((f) => {
          const units = featureUnits(f), cost = featureCost(f);
          return (
            <tr key={f.key}>
              <th scope="row" className="py-1.5 pr-2 text-left font-normal">
                {f.label}
                {units && <span className="block text-xs text-muted-foreground sm:hidden">{units}</span>}
              </th>
              <td className="py-1.5 text-right tabular-nums">{f.runs}</td>
              <td className="hidden py-1.5 pl-3 text-right tabular-nums text-muted-foreground sm:table-cell">{units || "—"}</td>
              {showCosts && <td className="py-1.5 pl-3 text-right tabular-nums">{cost}</td>}
            </tr>
          );
        })}
      </tbody>
      {showCosts && (
        <tfoot>
          <tr className="border-t font-medium">
            <th scope="row" className="pt-2 text-left font-medium">Est. AI cost</th>
            <td />
            <td className="hidden sm:table-cell" />
            <td className="pt-2 pl-3 text-right tabular-nums">{total}</td>
          </tr>
        </tfoot>
      )}
    </table>
  );
}

/** The Show costs switch: off for everyone until they turn it on. It saves at once and changes Activity without a reload. */
function ShowCostsRow({ showCosts }: { showCosts: boolean }) {
  const settings = useSettings();
  const write = useWriteSettings();
  return (
    <div className="flex items-center justify-between gap-4 border-b p-4">
      <div className="min-w-0">
        <Label htmlFor="show-costs" className="text-sm font-medium">Show costs</Label>
        <p className="text-xs text-muted-foreground">Show what AI work (auto-tagging, lenses and browser evaluations) costs, in Activity and below. Page rendering and image reading are never shown in dollars.</p>
      </div>
      <Switch id="show-costs" checked={showCosts} disabled={!settings.data} onCheckedChange={(checked) => void write({ showCosts: checked })} />
    </div>
  );
}

/** `keys`: the owner's API keys (null while loading), to show the start of a key's secret and tell apart keys that share a name. */
function UsageSection({ usage, error, keys, showCosts }: { usage: Usage | null; error: string; keys: ApiKey[] | null; showCosts: boolean }) {
  return (
    <Section title="Usage" description={`Links you can save per hour, and what your work ${showCosts ? "cost" : "used"} this month. Duplicates do not count.`}>
      <ShowCostsRow showCosts={showCosts} />
      {error ? (
        <p className="p-4 text-sm text-destructive">{error}</p>
      ) : !usage ? (
        <p className="p-4 text-sm text-muted-foreground" aria-busy="true">Loading…</p>
      ) : (
        <>
          <LinksWindow quota={usage.quotas.links} />
          <div className="border-t p-4">
            <h3 className="text-sm font-medium">This month ({monthName.format(new Date(usage.month.start))})</h3>
            <div className="mt-3 flex items-baseline justify-between gap-3">
              <h4 className="text-sm">Links saved</h4>
              <span className="text-sm tabular-nums">{usage.month.links}</span>
            </div>
            <ul aria-label="Links saved by source" className="mt-1 flex flex-col gap-1 text-sm text-muted-foreground">
              <li className="flex justify-between gap-3">
                <span>Web</span>
                <span className="tabular-nums">{usage.month.web}</span>
              </li>
              {usage.month.apiKeys.map((key) => {
                const listed = keys?.find((k) => k.id === key.id);
                return (
                  <li key={key.id} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate">API key: {key.name}</span>
                      {listed && <code className="font-mono text-xs">{listed.prefix}…</code>}
                      {key.status !== "active" && (
                        <Badge variant="outline" className="text-muted-foreground">
                          {key.status === "revoked" ? "Revoked" : "Deleted"}
                        </Badge>
                      )}
                    </span>
                    <span className="tabular-nums">{key.links}</span>
                  </li>
                );
              })}
              {usage.month.slack.map((workspace) => (
                <li key={workspace.teamId} className="flex items-center justify-between gap-3">
                  <span className="truncate">Slack: {workspace.name}</span>
                  <span className="tabular-nums">{workspace.links}</span>
                </li>
              ))}
            </ul>
            <h4 className="mt-5 text-sm">By feature</h4>
            <FeatureTable month={usage.month} showCosts={showCosts} />
          </div>
        </>
      )}
    </Section>
  );
}

/**
 * `keys`: the list, owned by the page's query (null while loading). `monthly`: this month's new
 * Links per key id (null while loading); keys that added none are absent.
 */
function ApiKeys({
  keys,
  loadError,
  monthly,
}: {
  keys: ApiKey[] | null;
  loadError: string;
  monthly: Record<string, number> | null;
}) {
  const writeKeys = useWriteApiKeys();
  const invalidateUsage = useInvalidateUsage();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  // The full secret lives only in this state: it is gone once dismissed or the page is left.
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);
  const [createError, setCreateError] = useState("");
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [deleting, setDeleting] = useState<ApiKey | null>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setCreateError("");
    try {
      const r = await unwrap(authClient.apiKey.create({ name: name.trim() }));
      writeKeys((list) => [keyView(r), ...list]);
      setCreated({ name: r.name ?? "", secret: r.key });
      setName("");
    } catch (error) {
      setCreateError((error as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const setEnabled = async (key: ApiKey, enabled: boolean) => {
    try {
      const r = await unwrap(authClient.apiKey.update({ keyId: key.id, enabled }));
      writeKeys((list) => list.map((k) => (k.id === key.id ? keyView(r) : k)));
      invalidateUsage();
      toast.success(`“${key.name}” ${enabled ? "enabled" : "revoked"}`);
    } catch (error) {
      toast.error((error as Error).message);
    }
    setRevoking(null);
  };

  const remove = async (key: ApiKey) => {
    try {
      await unwrap(authClient.apiKey.delete({ keyId: key.id }));
      writeKeys((list) => list.filter((k) => k.id !== key.id));
      invalidateUsage();
      toast.success(`“${key.name}” deleted`);
    } catch (error) {
      toast.error((error as Error).message);
    }
    setDeleting(null);
  };

  const active = keys?.filter((k) => k.status === "active") ?? [];
  const revoked = keys?.filter((k) => k.status === "revoked") ?? [];

  const details = (key: ApiKey) => (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex items-center gap-2">
        <span className="truncate text-sm font-medium">{key.name}</span>
        <Badge variant={key.status === "active" ? "secondary" : "outline"} className={key.status === "revoked" ? "text-muted-foreground" : undefined}>
          {key.status === "active" ? "Active" : "Revoked"}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <code className="font-mono">{key.prefix}…</code>
        <span>Created {day.format(new Date(key.createdAt))}</span>
        <span>{key.lastUsedAt ? `Last used ${relativeTime(key.lastUsedAt)}` : "Never used"}</span>
        {monthly && <span>{monthly[key.id] ?? 0} {(monthly[key.id] ?? 0) === 1 ? "link" : "links"} this month</span>}
      </div>
    </div>
  );

  return (
    <Section title="API keys" description="Keys only submit URLs to your library. They cannot read it.">
      <form onSubmit={create} className="flex items-end gap-2 border-b p-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Label htmlFor="api-key-name">Name</Label>
          <Input id="api-key-name" value={name} maxLength={32} placeholder="e.g. Shortcuts" onChange={(e) => setName(e.target.value)} />
        </div>
        <Button type="submit" disabled={creating || !name.trim()}>
          {creating ? <Loader2 className="animate-spin" /> : <KeyRound />}
          Create key
        </Button>
      </form>
      {createError && (
        <p role="alert" className="border-b p-4 text-sm text-destructive">
          {createError}
        </p>
      )}
      {created && (
        <div role="status" className="flex flex-col gap-2 border-b bg-muted/40 p-4">
          <p className="text-sm">Copy the key for “{created.name}” now. It will not be shown again.</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border bg-background px-2 py-1.5 font-mono text-xs" aria-label="New API key">
              {created.secret}
            </code>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void navigator.clipboard.writeText(created.secret).then(
                  () => toast("API key copied"),
                  () => toast.error("Could not copy. Select the key and copy it."),
                );
              }}
            >
              <Copy />
              Copy
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setCreated(null)}>
              Done
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">Try it from a terminal:</p>
          <div className="flex items-start gap-2">
            <pre className="min-w-0 flex-1 overflow-x-auto rounded-md border bg-background px-2 py-1.5 font-mono text-xs" aria-label="curl example">
              <code>{uploadCurl(window.location.origin, created.secret)}</code>
            </pre>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void navigator.clipboard.writeText(uploadCurl(window.location.origin, created.secret)).then(
                  () => toast("curl example copied"),
                  () => toast.error("Could not copy. Select the example and copy it."),
                );
              }}
            >
              <Copy />
              Copy curl
            </Button>
          </div>
        </div>
      )}
      {loadError ? (
        <p className="p-4 text-sm text-destructive">{loadError}</p>
      ) : !keys ? (
        <p className="p-4 text-sm text-muted-foreground" aria-busy="true">Loading…</p>
      ) : !keys.length ? (
        <p className="p-4 text-sm text-muted-foreground">No API keys yet.</p>
      ) : (
        <>
          {active.length ? (
            <ul aria-label="API keys" className="divide-y">
              {active.map((key) => (
                <li key={key.id} className="flex items-center gap-3 p-4">
                  {details(key)}
                  <Button variant="ghost" size="sm" onClick={() => setRevoking(key)}>
                    Revoke
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeleting(key)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="p-4 text-sm text-muted-foreground">No active API keys.</p>
          )}
          {revoked.length > 0 && (
            <details className="group border-t">
              <summary className="flex cursor-pointer list-none items-center gap-2 p-4 text-sm font-medium [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-4 group-open:rotate-90" />
                Revoked keys ({revoked.length})
              </summary>
              <ul aria-label="Revoked API keys" className="max-h-72 divide-y overflow-y-auto border-t">
                {revoked.map((key) => (
                  <li key={key.id} className="flex items-center gap-3 p-4">
                    {details(key)}
                    <Button variant="ghost" size="sm" onClick={() => void setEnabled(key, true)}>
                      Enable
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setDeleting(key)}>
                      Delete
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      <AlertDialog open={!!revoking} onOpenChange={(o) => !o && setRevoking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke “{revoking?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Anything using this key stops working immediately. The key moves to Revoked keys, where you can enable or delete it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => revoking && void setEnabled(revoking, false)}>Revoke</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The key is removed for good and anything using it stops working. Links it already added stay in your library and in Usage, marked as deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => deleting && void remove(deleting)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}

/** Slack's mark in one colour. */
function SlackMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" />
    </svg>
  );
}

export const slackConnectionsKey = ["slack", "connections"] as const;
export const slackChannelsKey = ({ teamId, slackUserId }: Pick<SlackConnection, "teamId" | "slackUserId">) => ["slack", "channels", teamId, slackUserId] as const;
export const slackImportsKey = ({ teamId, slackUserId }: Pick<SlackConnection, "teamId" | "slackUserId">) => ["slack", "imports", teamId, slackUserId] as const;
type ChannelsRead = { channels: SlackChannel[]; selected: string[] };
type ImportsRead = { imports: SlackImport[] };
type ApiError = Error & { status?: number; data?: { code?: string } };

/** "Add to Slack" is a link, so the browser makes a top-level navigation: the install's cookie and Slack's redirect need one. */
const INSTALL_URL = "/api/slack/install";

/** The channels of one workspace as checkboxes. `channels` is null while loading. */
export function ChannelPickerView({
  connection,
  channels,
  selected,
  error,
  saving,
  onToggle,
  onRetry,
  imports = [],
  importing = null,
  onImport = () => {},
  onCancelImport = () => {},
}: {
  connection: Pick<SlackConnection, "teamId" | "teamName" | "slackUserId">;
  channels: SlackChannel[] | null;
  selected: string[];
  error: { message: string; reconnect: boolean } | null;
  saving: boolean;
  onToggle: (id: string, on: boolean) => void;
  onRetry: () => void;
  /** The connection's imports, by channel. An allowed channel offers one. */
  imports?: SlackImport[];
  /** The channel whose start or Cancel is being sent. */
  importing?: string | null;
  onImport?: (id: string) => void;
  onCancelImport?: (id: string) => void;
}) {
  const ticked = new Set(selected);
  const importOf = new Map(imports.map((i) => [i.channelId, i]));
  return (
    <div className="flex flex-col gap-2">
      {error ? (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-sm text-destructive">{error.message}</p>
          {error.reconnect ? (
            <Button asChild variant="outline" size="sm">
              <a href={INSTALL_URL}>Connect again</a>
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )}
        </div>
      ) : !channels ? (
        <p className="text-sm text-muted-foreground" aria-busy="true">Loading channels…</p>
      ) : !channels.length ? (
        <p className="text-sm text-muted-foreground">No channels yet. Add Linklog to a channel you are in, then come back.</p>
      ) : (
        <ul aria-label={`Channels in ${connection.teamName}`} className="flex flex-col gap-1.5">
          {channels.map((channel) => {
            const id = `slack-channel-${connection.teamId}-${connection.slackUserId}-${channel.id}`;
            return (
              <li key={channel.id} className="flex items-start gap-2">
                <Checkbox id={id} className="mt-0.5" checked={ticked.has(channel.id)} disabled={saving} onCheckedChange={(on) => onToggle(channel.id, on === true)} />
                <div className="flex min-w-0 flex-col gap-1.5">
                  <Label htmlFor={id} className="min-w-0 font-normal leading-snug [overflow-wrap:anywhere]">
                    {channel.isPrivate ? <Lock className="size-3 text-muted-foreground" aria-label="Private" /> : "#"}
                    {channel.name}
                  </Label>
                  {ticked.has(channel.id) && (
                    <ChannelImport
                      channel={channel.isPrivate ? channel.name : `#${channel.name}`}
                      imp={importOf.get(channel.id)}
                      busy={importing === channel.id}
                      onImport={() => onImport(channel.id)}
                      onCancel={() => onCancelImport(channel.id)}
                    />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Missing a channel? <code className="font-mono">/invite @Linklog</code> in Slack.
      </p>
    </div>
  );
}

/** An allowed channel's import: its progress or outcome, and Import earlier links or Cancel. */
function ChannelImport({ channel, imp, busy, onImport, onCancel }: { channel: string; imp: SlackImport | undefined; busy: boolean; onImport: () => void; onCancel: () => void }) {
  const row = importRowState(imp, channel);
  return (
    <div className="flex flex-col gap-1.5">
      {row.line && (
        <p role="status" className={`text-xs [overflow-wrap:anywhere] ${row.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}>
          {row.line}
        </p>
      )}
      {row.note && <p className="text-xs text-muted-foreground">{row.note}</p>}
      {row.action !== "none" && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" aria-label={`Import earlier links from ${channel}`} disabled={busy || row.action === "cancel"} onClick={onImport}>
            Import earlier links
          </Button>
          {row.action === "cancel" && (
            <Button variant="ghost" size="sm" aria-label={`Cancel the import of ${channel}`} disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ChannelPicker({ connection }: { connection: SlackConnection }) {
  const client = useQueryClient();
  const key = slackChannelsKey(connection);
  const read = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiRead<ChannelsRead>(`/slack/connections/${encodeURIComponent(connection.teamId)}/${encodeURIComponent(connection.slackUserId)}/channels`, signal),
  });
  const [saving, setSaving] = useState(false);
  const importsKey = slackImportsKey(connection);
  const imports = useQuery({
    queryKey: importsKey,
    queryFn: ({ signal }) => apiRead<ImportsRead>(`/slack/connections/${encodeURIComponent(connection.teamId)}/${encodeURIComponent(connection.slackUserId)}/imports`, signal),
    refetchInterval: (query) => importsPollInterval(query.state.data),
  });
  const [importing, setImporting] = useState<string | null>(null);
  /** Sends a start or Cancel and puts the import it answers in the list. A start that finds one running refreshes it. */
  const sendImport = async (channelId: string, send: typeof startSlackImport) => {
    setImporting(channelId);
    try {
      const { import: imp } = await send(connection, channelId);
      client.setQueryData<ImportsRead>(importsKey, (data) => ({ imports: [...(data?.imports ?? []).filter((i) => i.channelId !== channelId), imp] }));
    } catch (error) {
      if ((error as ApiError).data?.code !== "slack-import-running") toast.error((error as Error).message);
    } finally {
      setImporting(null);
      void client.invalidateQueries({ queryKey: importsKey });
    }
  };

  const toggle = async (id: string, on: boolean) => {
    if (!read.data) return;
    setSaving(true);
    try {
      const saved = await saveSlackChannels(connection, nextSelection(read.data.selected, read.data.channels.map((c) => c.id), id, on));
      void client.cancelQueries({ queryKey: key });
      client.setQueryData<ChannelsRead>(key, (data) => data && { ...data, selected: saved.channels });
      // Removing a channel cancels its import.
      if (!on) void client.invalidateQueries({ queryKey: importsKey });
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const failure = read.data ? undefined : (read.error as ApiError | null);
  return (
    <ChannelPickerView
      connection={connection}
      channels={read.data?.channels ?? null}
      selected={read.data?.selected ?? []}
      error={failure ? { message: failure.message, reconnect: failure.data?.code === "slack-reconnect" } : null}
      saving={saving}
      onToggle={(id, on) => void toggle(id, on)}
      onRetry={() => void read.refetch()}
      imports={imports.data?.imports}
      importing={importing}
      onImport={(id) => void sendImport(id, startSlackImport)}
      onCancelImport={(id) => void sendImport(id, cancelSlackImport)}
    />
  );
}

/** Slack connections and the channels that count. It is absent where the server has no Slack app configured. */
export function SlackSection() {
  const connections = useQuery({
    queryKey: slackConnectionsKey,
    queryFn: ({ signal }) => apiRead<{ connections: SlackConnection[] }>("/slack/connections", signal),
  });
  const client = useQueryClient();
  const [disconnecting, setDisconnecting] = useState<SlackConnection | null>(null);
  const disconnect = (connection: SlackConnection) =>
    runDisconnect(connection, {
      send: disconnectSlack,
      refresh: () => {
        void client.invalidateQueries({ queryKey: slackConnectionsKey });
        client.removeQueries({ queryKey: slackChannelsKey(connection) });
      },
      reconnect: () => window.location.assign(INSTALL_URL),
      toaster: { success: (m) => toast.success(m), message: (m) => toast(m), error: (m, action) => toast.error(m, action && { action }) },
    });
  // Slack's callback returns here with the outcome in the address. Show it once, then drop it.
  useEffect(() => showSlackOutcome(window.location, window.history, toast), []);
  const failure = connections.data ? undefined : (connections.error as ApiError | null);
  if (failure?.status === 404) return null;
  const list = connections.data?.connections;

  return (
    <Section title="Slack" description="Links you post in the channels you pick are saved to your library.">
      <div className={`flex items-center justify-between gap-3 p-4 ${list?.length ? "border-b" : ""}`}>
        <p className="text-sm text-muted-foreground">{list?.length ? "Connect another workspace." : "Connect a workspace to save links from Slack."}</p>
        <Button asChild>
          <a href={INSTALL_URL}>
            <SlackMark />
            Add to Slack
          </a>
        </Button>
      </div>
      {failure ? (
        <p role="alert" className="border-t p-4 text-sm text-destructive">{failure.message}</p>
      ) : !list ? (
        <p className="border-t p-4 text-sm text-muted-foreground" aria-busy="true">Loading…</p>
      ) : (
        list.length > 0 && (
          <ul aria-label="Slack workspaces" className="divide-y">
            {list.map((connection) => (
              <li key={`${connection.teamId}/${connection.slackUserId}`} className="flex flex-col gap-3 p-4">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="truncate text-sm font-medium">{connection.teamName}</h3>
                  <Button variant="ghost" size="sm" aria-label={`Disconnect ${connection.teamName}`} onClick={() => setDisconnecting(connection)}>
                    Disconnect
                  </Button>
                </div>
                <ChannelPicker connection={connection} />
              </li>
            ))}
          </ul>
        )
      )}
      <AlertDialog open={!!disconnecting} onOpenChange={(o) => !o && setDisconnecting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Disconnect “{disconnecting?.teamName}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Linklog stops saving links from this workspace. Links already saved stay in your library. If you are the last person in the workspace using Linklog, Linklog is also removed from it in Slack.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => disconnecting && void disconnect(disconnecting)}>
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}
