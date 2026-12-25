import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { toast } from "sonner";
import { apiRead, cancelSlackImport, disconnectSlack, saveSlackChannels, startSlackImport } from "../../api";
import { importRowState, importsPollInterval, nextSelection, runDisconnect, showSlackOutcome } from "../../lib/slack-settings";
import type { SlackChannel, SlackConnection, SlackImport } from "../../types";
import { workspaceOption } from "./options";
import { Heading, ReadError } from "./parts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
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
type ConnectionsRead = { connections: SlackConnection[] };

/** The user's Slack connections, or null where the server has no Slack app configured (it answers 404). */
export const useSlackConnections = () =>
  useQuery<ConnectionsRead | null, ApiError>({
    queryKey: slackConnectionsKey,
    queryFn: ({ signal }) => apiRead<ConnectionsRead>("/slack/connections", signal).catch((error: ApiError) => {
      if (error.status === 404) return null;
      throw error;
    }),
  });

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
        <div data-option="channels-else import-else" className="flex items-center justify-between gap-3">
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
        <p data-option="channels-else import-else" className="text-sm text-muted-foreground">No channels yet. Add Linklog to a channel you are in, then come back.</p>
      ) : (
        <ul aria-label={`Channels in ${connection.teamName}`} data-option="channels" className="flex flex-col gap-1.5">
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
      {!error && channels && channels.length > 0 && !channels.some((c) => ticked.has(c.id)) && (
        <p data-option="import-else" className="text-xs text-muted-foreground">Pick a channel to save its links. Then you can import its earlier ones.</p>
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
        <p role="status" data-option={row.action === "cancel" ? "import-else" : undefined} className={`text-xs [overflow-wrap:anywhere] ${row.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}>
          {row.line}
        </p>
      )}
      {row.note && <p className="text-xs text-muted-foreground">{row.note}</p>}
      {row.action !== "none" && (
        <div data-option={row.action === "cancel" ? undefined : "import"} className="flex flex-wrap gap-2">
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

/** Slack connections and the channels that count. */
export function SlackSection() {
  const connections = useSlackConnections();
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
  if (connections.data === null) return <p className="mt-10 text-sm text-muted-foreground">This Linklog server isn’t connected to Slack.</p>;
  const list = connections.data?.connections;

  return (
    <>
      <Heading>Add a workspace</Heading>
      <div data-option="add-workspace" className="flex items-center justify-between gap-3 py-3">
        <p className="text-sm text-muted-foreground">{list?.length ? "Connect another workspace." : "Connect a workspace to save links from Slack."}</p>
        <Button asChild>
          <a href={INSTALL_URL}>
            <SlackMark />
            Add to Slack
          </a>
        </Button>
      </div>
      {!list ? (
        connections.error ? <ReadError message={connections.error.message} onRetry={() => void connections.refetch()} /> : <p className="py-3 text-sm text-muted-foreground" aria-busy="true">Loading…</p>
      ) : (
        list.length > 0 && (
          <>
          <Heading>Connected workspaces</Heading>
          <ul aria-label="Slack workspaces">
            {list.map((connection) => (
              <li key={`${connection.teamId}/${connection.slackUserId}`} data-option={workspaceOption(connection)} className="flex flex-col gap-3 py-3">
                <div data-option="disconnect" className="flex items-center justify-between gap-3">
                  <h4 className="truncate text-sm font-medium">{connection.teamName}</h4>
                  <Button variant="outline" size="sm" aria-label={`Disconnect ${connection.teamName}`} onClick={() => setDisconnecting(connection)}>
                    Disconnect
                  </Button>
                </div>
                <ChannelPicker connection={connection} />
              </li>
            ))}
          </ul>
          </>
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
    </>
  );
}
