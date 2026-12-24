import type { ComponentType, MouseEvent, ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { useSettings } from "../../entities";
import { cn } from "../../lib/utils";
import { AdminFeedbackSection } from "./AdminFeedback";
import { AdminUsageSection } from "./AdminUsage";
import { AlertsSection, AlertWatch, OpenAlerts } from "./Alerts";

/**
 * The pages under /admin, in the navigation's order. Each reads its own `/api/admin/*` route, which checks the
 * permission itself. A new one adds its address, its name and its component here, and `Count` if its link shows a number.
 */
export const ADMIN_SECTIONS: { path: string; label: string; Section: ComponentType; Count?: ComponentType }[] = [
  { path: "/admin", label: "Usage and costs", Section: AdminUsageSection },
  { path: "/admin/feedback", label: "Feedback", Section: AdminFeedbackSection },
  { path: "/admin/alerts", label: "Alerts", Section: AlertsSection, Count: OpenAlerts },
];

/** The admin pages' frame: the way back, the navigation and the open section. To a user who is not an admin it is a page that does not exist. */
export function AdminPage({ path, onNavigate }: { path: string; onNavigate: (to: string) => void }) {
  const settings = useSettings();
  const open = ADMIN_SECTIONS.find((s) => s.path === path.replace(/\/+$/, ""));
  const back = (
    <Button variant="outline" onClick={() => onNavigate("/")}>
      <ArrowLeft />
      Back to library
    </Button>
  );
  if (!settings.data)
    return settings.error ? (
      <Message title="Could not open this page" text={settings.error.message}>
        <Button onClick={() => void settings.refetch()} disabled={settings.isFetching}>Try again</Button>
        {back}
      </Message>
    ) : (
      <div className="min-h-dvh bg-background" aria-busy="true" />
    );
  if (!settings.data.admin || !open) return <Message title="Page not found" text="There is nothing at this address.">{back}</Message>;
  // A plain click stays in the app; a modified one (a new tab, a new window) is the browser's.
  const follow = (e: MouseEvent, to: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onNavigate(to);
  };
  return (
    <div className="min-h-dvh bg-background">
      <div className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-6 md:py-10">
        <header className="flex items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label="Back to library" onClick={() => onNavigate("/")}>
            <ArrowLeft />
          </Button>
          <h1 className="text-lg font-semibold">Admin</h1>
        </header>
        <nav aria-label="Admin" className="flex flex-wrap gap-1 border-b pb-2">
          {ADMIN_SECTIONS.map(({ path: to, label, Count }) => (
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
