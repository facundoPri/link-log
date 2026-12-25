import { useId, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { signInAccountsRead } from "../../api";
import { authClient } from "../../auth-client";
import { CONNECT_PATH, isRecent } from "../../lib/google-sign-in";
import { GoogleMark } from "../GoogleMark";
import { ReadError, Row } from "./parts";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** A way into the account besides email links: `credential` is a password. */
export type SignIn = { id: string; providerId: string };
export const signInsKey = ["sign-ins"] as const;
/** The account's ways in, or null where the server has no Google (it answers 404). */
export const useSignIns = () => useQuery<SignIn[] | null>({ queryKey: signInsKey, queryFn: ({ signal }) => signInAccountsRead(signal) });

/** Settings › Account: connects Google, or disconnects it. Both ask for a recent sign-in first, which the server requires. Nothing where the server has no Google. */
export function GoogleSignIn({ email }: { email: string }) {
  const { data: signIns, error, refetch } = useSignIns();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!signIns) return error && <ReadError message="Could not check whether Google is connected." onRetry={() => void refetch()} />;
  const google = signIns.find((s) => s.providerId === "google");
  return (
    <Row id="google" label="Google" hint={google ? "Connected. You can sign in with Google." : "Sign in with Google as well as the way you do now"}>
      <AlertDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <AlertDialogTrigger asChild>
          <Button variant="outline" size="sm">{google ? "Disconnect Google" : <><GoogleMark />Connect Google</>}</Button>
        </AlertDialogTrigger>
        <AlertDialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
          // Radix starts on Cancel, and Settings behind takes an autoFocus back while this opens. Later steps use theirs.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.target as HTMLElement).querySelector<HTMLElement>("[data-autofocus]")?.focus();
          }}
        >
          <Steps email={email} google={google} password={signIns.some((s) => s.providerId === "credential")} busy={busy} onBusy={setBusy} onDone={() => setOpen(false)} />
        </AlertDialogContent>
      </AlertDialog>
    </Row>
  );
}

type Failure = { status?: number; code?: string } | null;
const errorText = (error: Failure, fallback: string) => {
  if (error?.status === 429) return "Too many attempts. Wait a minute and try again.";
  return error?.code === "INVALID_EMAIL_OR_PASSWORD" ? "Wrong password." : fallback;
};

type Send = () => Promise<string | null | undefined>;
type StepProps = { email: string; google: SignIn | undefined; password: boolean; busy: boolean; error: string | null; /** Runs one request; it answers what to show, if anything. */ run: (send: Send) => Promise<void> };
/** What a screen reader hears when a step gives way to the next; the first one is announced with the dialog. */
const NEWS = { prove: "Confirm it’s you first.", sent: "We sent the link. Check your inbox.", confirm: "That’s you. One step left." };

/** Mounted with the dialog. An older session signs in again the way the user does now, here or by an emailed link; then comes the change itself. */
function Steps({ onBusy, onDone, ...account }: Pick<StepProps, "email" | "google" | "password" | "busy"> & { onBusy: (busy: boolean) => void; onDone: () => void }) {
  const createdAt = authClient.useSession().data?.session.createdAt;
  const [step, setStep] = useState<keyof typeof NEWS>(() => (isRecent(createdAt) ? "confirm" : "prove"));
  const [news, setNews] = useState("");
  const go = (next: keyof typeof NEWS) => {
    setStep(next);
    setNews(NEWS[next]);
  };
  const [error, setError] = useState<string | null>(null);
  const run = async (send: Send) => {
    if (account.busy) return;
    onBusy(true);
    setError(null);
    try {
      setError((await send()) ?? null);
    } catch {
      setError("Linklog didn’t answer. Check your connection and try again.");
    } finally {
      onBusy(false);
    }
  };
  const props = { ...account, error, run };
  return (
    <>
      <p role="status" className="sr-only">{news}</p>
      {step === "prove" && <Prove {...props} onSent={() => go("sent")} onProved={() => go("confirm")} />}
      {step === "sent" && <Sent {...props} />}
      {step === "confirm" && <Confirm {...props} onOld={() => go("prove")} onDone={onDone} />}
    </>
  );
}

/** Where the keyboard starts in a step: `autoFocus` when it replaces another, the attribute when the dialog opens on it. */
const START = { autoFocus: true, "data-autofocus": true };

const purpose = (google: SignIn | undefined) => (google ? "disconnect" : "connect");
const Address = ({ children }: { children: string }) => <strong className="font-medium text-foreground [overflow-wrap:anywhere]">{children}</strong>;

/** What every step shows: its text, its error and its buttons. Without an `action` there is only a way out. `safe`: the keyboard starts on Cancel. */
function Step({ title, text, action, safe = !action, busy, error, errorId, onSubmit, children }: { title: string; text: ReactNode; action?: ReactNode; safe?: boolean; busy: boolean; error: string | null; errorId?: string; onSubmit?: () => void; children?: ReactNode }) {
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit?.();
  };
  return (
    <form onSubmit={submit} className="grid gap-4">
      <AlertDialogHeader className="place-items-start text-left">
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{text}</AlertDialogDescription>
      </AlertDialogHeader>
      {children}
      <p id={errorId} role="alert" className="text-sm text-destructive empty:hidden">{error}</p>
      <AlertDialogFooter>
        <AlertDialogCancel type="button" disabled={busy} {...(safe && START)}>{action ? "Cancel" : "Close"}</AlertDialogCancel>
        {action}
      </AlertDialogFooter>
    </form>
  );
}

function Submit({ busy, children, ...button }: ComponentProps<typeof Button> & { busy: boolean }) {
  return (
    <Button type="submit" className="aria-disabled:opacity-50" aria-disabled={busy} {...button}>
      {busy && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />}
      {children}
    </Button>
  );
}

function Sent({ email, google, busy, error }: StepProps) {
  return <Step title="Check your inbox" text={<>We sent a sign-in link to <Address>{email}</Address>. Open it in this browser to come back here and {purpose(google)} Google. It expires in 5 minutes.</>} busy={busy} error={error} />;
}

function Prove({ email, google, password, busy, error, run, onSent, onProved }: StepProps & { onSent: () => void; onProved: () => void }) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const to = purpose(google);
  const emailLink = () =>
    run(async () => {
      const { error } = await authClient.signIn.magicLink({ email, callbackURL: CONNECT_PATH, errorCallbackURL: CONNECT_PATH });
      if (error) return errorText(error, "Could not send the link. Try again.");
      onSent();
    });
  const checkPassword = () =>
    run(async () => {
      const { error } = await authClient.signIn.email({ email, password: typed });
      if (error) return errorText(error, "Could not check your password. Try again.");
      onProved();
    });
  if (!password)
    return (
      <Step
        title="Confirm it’s you"
        text={<>We’ll email a sign-in link to <Address>{email}</Address>. Open it in this browser and you’ll come back here to {to} Google.</>}
        action={<Submit busy={busy} {...START}>Email me a link</Submit>}
        busy={busy}
        error={error}
        onSubmit={() => void emailLink()}
      />
    );
  return (
    <Step title="Confirm it’s you" text={`Enter your Linklog password to ${to} Google.`} action={<Submit busy={busy}>Continue</Submit>} busy={busy} error={error} errorId={`${id}-error`} onSubmit={() => void checkPassword()}>
      <div className="grid gap-2">
        {/* So a password manager knows whose password this is. */}
        <input type="email" name="email" autoComplete="username" value={email} readOnly hidden />
        <Label htmlFor={id}>Password</Label>
        <Input id={id} type="password" name="password" autoComplete="current-password" required maxLength={128} {...START} className="text-base md:text-sm" value={typed} aria-describedby={`${id}-error`} onChange={(e) => setTyped(e.target.value)} />
        <Button type="button" variant="link" className="h-auto justify-self-start p-0 text-sm aria-disabled:opacity-50" aria-disabled={busy} onClick={() => void emailLink()}>Email me a sign-in link instead</Button>
      </div>
    </Step>
  );
}

function Confirm({ email, google, password, busy, error, run, onOld, onDone }: StepProps & { onOld: () => void; onDone: () => void }) {
  const client = useQueryClient();
  const connect = () =>
    run(async () => {
      const { error } = await authClient.linkSocial({ provider: "google", callbackURL: `${CONNECT_PATH}?google=connected`, errorCallbackURL: `${CONNECT_PATH}?via=google` });
      if (error?.code === "SESSION_NOT_FRESH") return void onOld();
      // Without an error the browser is already on its way to Google.
      if (error) return errorText(error, "Could not open Google. Try again.");
    });
  const disconnect = (accountId: string) =>
    run(async () => {
      const { error } = await authClient.unlinkAccount({ accountId });
      if (error?.code === "SESSION_NOT_FRESH") return void onOld();
      if (error) return errorText(error, "Could not disconnect Google. Try again.");
      await client.invalidateQueries({ queryKey: signInsKey });
      toast.success("Google is disconnected.");
      onDone();
    });
  if (google)
    return (
      <Step
        title="Disconnect Google?"
        text={<>You’ll sign in with {password && "your password or "}an email link to <Address>{email}</Address>. Your library stays as it is.</>}
        action={<Submit busy={busy} variant="destructive">Disconnect</Submit>}
        safe
        busy={busy}
        error={error}
        onSubmit={() => void disconnect(google.id)}
      />
    );
  return (
    <Step
      title="Connect Google?"
      text={<>Choose the Google account that uses <Address>{email}</Address>. You’ll be able to sign in with it as well as the way you do now. Linklog only learns its ID and email address.</>}
      action={<Submit busy={busy} {...START}>Continue to Google</Submit>}
      busy={busy}
      error={error}
      onSubmit={() => void connect()}
    />
  );
}
