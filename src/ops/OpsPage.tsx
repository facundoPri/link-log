import type { ComponentType, MouseEvent, ReactNode } from "react";
import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { cn } from "../lib/utils";
import { AlertsSection, AlertWatch, OpenAlerts } from "./Alerts";
import { useOpsSession } from "./api";
import { InboxSection } from "./Feedback";
import { CostsSection } from "./Usage";

/**
 * The pages of the operations web, in the navigation's order. Each reads its own `/api/ops/*` route. A new one adds its
 * address, its name and its component here, and `Count` if its link shows a number.
 */
export const OPS_SECTIONS: { path: string; label: string; Section: ComponentType; Count?: ComponentType }[] = [
  { path: "/", label: "Usage and costs", Section: CostsSection },
  { path: "/feedback", label: "Feedback", Section: InboxSection },
  { path: "/alerts", label: "Alerts", Section: AlertsSection, Count: OpenAlerts },
];

/** Cloudflare Access's own address, on every site it protects, to end its session. */
const SIGN_OUT = "/cdn-cgi/access/logout";

/** The frame of the operations web: who is signed in, the navigation and the open section. The server decides who gets here (worker/ops/app.ts). */
export function OpsPage({ path, onNavigate }: { path: string; onNavigate: (to: string) => void }) {
  const session = useOpsSession();
  const open = OPS_SECTIONS.find((s) => s.path === (path.replace(/\/+$/, "") || "/"));
  if (!session.data)
    return session.error ? (
      <Message title="Could not open this page" text={session.error.message}>
        <Button onClick={() => void session.refetch()} disabled={session.isFetching}>Try again</Button>
        <Button variant="outline" asChild><a href={SIGN_OUT}>Sign out</a></Button>
      </Message>
    ) : (
      <div className="min-h-dvh bg-background" aria-busy="true" />
    );
  if (!open)
    return (
      <Message title="Page not found" text="There is nothing at this address.">
        <Button variant="outline" onClick={() => onNavigate("/")}>Usage and costs</Button>
      </Message>
    );
  // A plain click stays in the page; a modified one (a new tab, a new window) is the browser's.
  const follow = (e: MouseEvent, to: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onNavigate(to);
  };
  return (
    <div className="min-h-dvh bg-background">
      <div className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-6 md:py-10">
        <header className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-lg font-semibold">Linklog operations</h1>
            <p className="truncate text-xs text-muted-foreground" title={session.data.operator}>{session.data.operator}</p>
          </div>
          <Button variant="outline" size="sm" asChild><a href={SIGN_OUT}><LogOut />Sign out</a></Button>
        </header>
        <nav aria-label="Operations" className="flex flex-wrap gap-1 border-b pb-2">
          {OPS_SECTIONS.map(({ path: to, label, Count }) => (
            <a
              key={to}
              href={to}
              aria-current={to === open.path ? "page" : undefined}
              onClick={(e) => follow(e, to)}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50",
                to === open.path ? "bg-accent font-medium" : "text-muted-foreground",
              )}
            >
              {label}
              {Count && <Count />}
            </a>
          ))}
        </nav>
        <main>
          <open.Section />
        </main>
      </div>
      <AlertWatch onNavigate={onNavigate} />
      <Toaster position="bottom-right" />
    </div>
  );
}

function Message({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-background px-4 text-center">
      <div>
        <h1 className="text-lg font-semibold">{title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{text}</p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">{children}</div>
    </main>
  );
}
