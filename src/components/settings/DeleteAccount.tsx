import { useId, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { deleteAccount } from "../../api";
import { Row } from "./parts";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Settings › Account's way out: the account's own email, typed, deletes it for good. */
export function DeleteAccount({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <Row id="delete-account" label="Delete account" hint="Deletes your library and everything else in your account, for good">
      <AlertDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <AlertDialogTrigger asChild>
          <Button variant="outline" size="sm" className="text-destructive hover:text-destructive">Delete account</Button>
        </AlertDialogTrigger>
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <Confirmation email={email} busy={busy} onBusy={setBusy} />
        </AlertDialogContent>
      </AlertDialog>
    </Row>
  );
}

/** Mounted with the dialog, so what was typed and any error go when it closes. */
function Confirmation({ email, busy, onBusy }: { email: string; busy: boolean; onBusy: (busy: boolean) => void }) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim().toLowerCase() === email.toLowerCase();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!matches || busy) return;
    onBusy(true);
    setError(null);
    try {
      // Once it is deleted the page reloads on the sign-in screen, so the dialog stays busy until then.
      await deleteAccount(typed);
    } catch (e) {
      setError((e as Error).message);
      onBusy(false);
    }
  };
  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-4">
      <AlertDialogHeader className="place-items-start text-left">
        <AlertDialogTitle>Delete your account?</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-2">
            <p>It’s deleted right away and can’t be undone.</p>
            <ul className="list-disc space-y-1 pl-4">
              <li>Your links, their saved content, tags, lenses and results are deleted.</li>
              <li>You’re signed out everywhere, and the extension stops working with this account.</li>
              <li>Your API keys stop working. Slack stops saving links, and Linklog is removed from workspaces where nobody else uses it.</li>
              <li>You can sign up again with this email, but you start with an empty account.</li>
            </ul>
            <p>
              Backup copies expire within 30 days. <a href="/privacy" target="_blank" rel="noreferrer" className="underline underline-offset-2">Privacy policy</a>
            </p>
          </div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div className="grid gap-2">
        <Label htmlFor={id} className="block font-normal leading-snug [overflow-wrap:anywhere]">
          Type <strong className="font-medium">{email}</strong> to confirm
        </Label>
        <Input
          id={id}
          type="email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="text-base md:text-sm"
          value={typed}
          disabled={busy}
          aria-describedby={`${id}-error`}
          onChange={(e) => setTyped(e.target.value)}
        />
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive empty:hidden">{error}</p>
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel type="button" disabled={busy}>Cancel</AlertDialogCancel>
        <Button type="submit" variant="destructive" disabled={!matches || busy}>
          {busy && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />}
          {busy ? "Deleting…" : "Delete account"}
        </Button>
      </AlertDialogFooter>
    </form>
  );
}
