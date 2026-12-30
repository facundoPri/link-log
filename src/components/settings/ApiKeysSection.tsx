import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Copy, KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiKeysRead, createApiKey, type PluginKey } from "../../api";
import { announceUnauthorized, authClient } from "../../auth-client";
import { useInvalidateUsage, useUsageSummary } from "../../entities";
import { relativeTime } from "../../lib/time";
import { mcpCommand, uploadCurl } from "../../lib/upload-curl";
import type { ApiKey, KeyAccess } from "../../types";
import { keyOption } from "./options";
import { Heading, ReadError } from "./parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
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

const day = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

const ACCESS: { value: KeyAccess; label: string; hint: string }[] = [
  { value: "write", label: "Save links", hint: "Add URLs to your library" },
  { value: "read", label: "Search your library", hint: "Read titles, saved content, tags and lens results" },
];

// Keys are created by Linklog's own route, which sets what they may do. The rest goes through the API key plugin's
// routes (/api/auth/api-key/*), by Better Auth's client.
const keyView = (k: PluginKey): ApiKey => ({
  id: k.id,
  name: k.name ?? "",
  prefix: k.start ?? "",
  createdAt: new Date(k.createdAt).toISOString(),
  lastUsedAt: k.lastRequest ? new Date(k.lastRequest).toISOString() : null,
  status: k.enabled ? "active" : "revoked",
  access: k.permissions ? ACCESS.map((a) => a.value).filter((a) => k.permissions?.links?.includes(a)) : ["write"],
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
export const useApiKeys = () => useQuery({ queryKey: apiKeysKey, queryFn: listKeys });
/** Writes a key list a mutation produced. An in-flight list request is cancelled first, so an older answer can't overwrite it. */
function useWriteApiKeys() {
  const client = useQueryClient();
  return (update: (list: ApiKey[]) => ApiKey[]) => {
    void client.cancelQueries({ queryKey: apiKeysKey });
    client.setQueryData<ApiKey[]>(apiKeysKey, (list) => update(list ?? []));
  };
}

/** Creates a key. The full secret lives only in this state: it is gone once dismissed or Settings is closed. */
export function useCreateApiKey() {
  const writeKeys = useWriteApiKeys();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; secret: string; access: KeyAccess[] } | null>(null);
  const [error, setError] = useState("");
  /** Answers whether the key was created. */
  const create = async (name: string, access: KeyAccess[]) => {
    setCreating(true);
    setError("");
    try {
      const r = await createApiKey(name, access);
      writeKeys((list) => [keyView(r), ...list]);
      setCreated({ name: r.name ?? "", secret: r.key, access });
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setCreating(false);
    }
  };
  return { create, creating, created, error, dismiss: () => setCreated(null) };
}

/** A command with the new secret in it, to copy while it is shown. */
function Example({ title, name, button, text }: { title: string; name: string; button: string; text: string }) {
  return (
    <>
      <p className="text-sm text-muted-foreground">{title}</p>
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 overflow-x-auto rounded-md border bg-background px-2 py-1.5 font-mono text-xs" aria-label={name}>
          <code>{text}</code>
        </pre>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void navigator.clipboard.writeText(text).then(
              () => toast(`${name} copied`),
              () => toast.error("Could not copy. Select the example and copy it."),
            );
          }}
        >
          <Copy />
          {button}
        </Button>
      </div>
    </>
  );
}

/** The owner's API keys: create one, and revoke, enable or delete the ones there are. */
export function ApiKeysSection({ newKey: { create, creating, created, error: createError, dismiss } }: { newKey: ReturnType<typeof useCreateApiKey> }) {
  const list = useApiKeys();
  const usage = useUsageSummary().data;
  const keys = list.data;
  // This month's new links per key; keys that added none are absent.
  const monthly = usage && Object.fromEntries(usage.month.apiKeys.map((k) => [k.id, k.links]));
  const writeKeys = useWriteApiKeys();
  const invalidateUsage = useInvalidateUsage();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<KeyAccess[]>(["write"]);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [deleting, setDeleting] = useState<ApiKey | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!(await create(name.trim(), access))) return;
    setName("");
    // The next key starts with the least again.
    setAccess(["write"]);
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
        <span>{ACCESS.filter((a) => key.access.includes(a.value)).map((a) => a.label).join(" · ") || "No access"}</span>
        <span>Created {day.format(new Date(key.createdAt))}</span>
        <span>{key.lastUsedAt ? `Last used ${relativeTime(key.lastUsedAt)}` : "Never used"}</span>
        {monthly && <span>{monthly[key.id] ?? 0} {(monthly[key.id] ?? 0) === 1 ? "link" : "links"} this month</span>}
      </div>
    </div>
  );

  return (
    <>
      <Heading>Create a key</Heading>
      <form onSubmit={submit} data-option="create-key" className="flex flex-col gap-3 py-3">
        <div className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Label htmlFor="api-key-name">Name</Label>
            <Input id="api-key-name" value={name} maxLength={32} placeholder="e.g. Shortcuts" onChange={(e) => setName(e.target.value)} />
          </div>
          <Button type="submit" disabled={creating || !name.trim() || !access.length}>
            {creating ? <Loader2 className="animate-spin" /> : <KeyRound />}
            Create key
          </Button>
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-medium">This key can</legend>
          {ACCESS.map(({ value, label, hint }) => (
            <div key={value} className="flex items-start gap-2">
              <Checkbox
                id={`api-key-${value}`}
                className="mt-0.5"
                checked={access.includes(value)}
                aria-describedby={`api-key-${value}-hint`}
                onCheckedChange={(on) => setAccess((list) => (on === true ? [...list, value] : list.filter((a) => a !== value)))}
              />
              <div className="flex flex-col gap-0.5">
                <Label htmlFor={`api-key-${value}`}>{label}</Label>
                <p id={`api-key-${value}-hint`} className="text-xs text-muted-foreground">{hint}</p>
              </div>
            </div>
          ))}
        </fieldset>
      </form>
      {createError && (
        <p role="alert" className="py-3 text-sm text-destructive">
          {createError}
        </p>
      )}
      {created && (
        <div role="status" className="my-2 flex flex-col gap-2 rounded-lg bg-muted/50 p-4">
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
            <Button variant="ghost" size="sm" onClick={dismiss}>
              Done
            </Button>
          </div>
          {created.access.includes("write") && <Example title="Try it from a terminal:" name="curl example" button="Copy curl" text={uploadCurl(window.location.origin, created.secret)} />}
          <Example title="Connect Claude Code to it (MCP):" name="MCP command" button="Copy command" text={mcpCommand(window.location.origin, created.secret)} />
        </div>
      )}
      <Heading>Your keys</Heading>
      {!keys ? (
        list.error ? <ReadError message={list.error.message} onRetry={() => void list.refetch()} /> : <p className="py-3 text-sm text-muted-foreground" aria-busy="true">Loading…</p>
      ) : !keys.length ? (
        <p className="py-3 text-sm text-muted-foreground">No API keys yet.</p>
      ) : (
        <>
          {active.length ? (
            <ul aria-label="API keys" data-option="active-keys">
              {active.map((key) => (
                <li key={key.id} data-option={keyOption(key.id)} className="flex items-center gap-2 py-2.5">
                  {details(key)}
                  <Button variant="outline" size="sm" onClick={() => setRevoking(key)}>
                    Revoke
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setDeleting(key)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-3 text-sm text-muted-foreground">No active API keys.</p>
          )}
          {revoked.length > 0 && (
            <details data-option="revoked-keys" className="group mt-2">
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-2.5 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-4 group-open:rotate-90" />
                Revoked keys ({revoked.length})
              </summary>
              <ul aria-label="Revoked API keys" className="pl-6 max-sm:pl-0">
                {revoked.map((key) => (
                  <li key={key.id} data-option={keyOption(key.id)} className="flex items-center gap-2 py-2.5">
                    {details(key)}
                    <Button variant="outline" size="sm" onClick={() => void setEnabled(key, true)}>
                      Enable
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setDeleting(key)}>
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
    </>
  );
}
