import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, ChevronLeft, Gauge, Hash, KeyRound, LogOut, MessageSquare, Search, X, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { useSettings } from "../../entities";
import { useTakesFeedback } from "../../feedbackData";
import { showConnectOutcome } from "../../lib/google-sign-in";
import { focusInSidebar } from "../../lib/sidebar-focus";
import type { SettingsRoute, SettingsSection } from "../../lib/settings-route";
import { ApiKeysSection, useApiKeys, useCreateApiKey } from "./ApiKeysSection";
import { DeleteAccount } from "./DeleteAccount";
import { FeedbackSection } from "./FeedbackSection";
import { GoogleSignIn, useSignIns } from "./GoogleSignIn";
import { LoadSettings } from "./LoadSettings";
import { searchSettings, SECTIONS, settingsOptions, type SettingsOption } from "./options";
import { Heading, Row } from "./parts";
import { SlackSection, useSlackConnections } from "./SlackSection";
import { UsageSection } from "./UsageSection";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const ICONS: Partial<Record<SettingsSection, LucideIcon>> = { usage: Gauge, browser: AppWindow, "api-keys": KeyRound, slack: Hash, feedback: MessageSquare };
const GROUPS: { name: string; sections: SettingsSection[] }[] = [
  { name: "Account", sections: ["account", "usage"] },
  { name: "Save links from", sections: ["browser", "api-keys", "slack"] },
  { name: "Help", sections: ["feedback"] },
];

const phone = () => window.matchMedia("(max-width: 767px)").matches;

export type SettingsWindowProps = {
  account: { email: string };
  /** Which section is open, or null while Settings is closed. */
  route: SettingsRoute | null;
  /** Opens a section. With `push`, Back returns to what was open. */
  onSection: (section: SettingsSection, push: boolean) => void;
  /** Returns to a phone's list of sections. */
  onList: () => void;
  onClose: () => void;
  onSignOut: () => void;
  onAdmin: () => void;
};

/** Settings, in a window over the library: the library stays as it was, and only the open section scrolls. */
export function SettingsWindow(props: SettingsWindowProps) {
  const { route, onClose } = props;
  // While the window fades out it keeps showing what it showed.
  const [shown, setShown] = useState(route);
  if (route && (route.section !== shown?.section || route.from !== shown?.from)) setShown(route);
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  return (
    <Dialog open={!!route} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        ref={box}
        aria-describedby={undefined}
        showCloseButton={false}
        overlayClassName="bg-black/60"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          opener.current = document.activeElement;
          // A phone would raise its keyboard over the list.
          (phone() ? box.current : (box.current?.querySelector<HTMLElement>("[role=combobox]") ?? box.current))?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const from = opener.current;
          // Opened from the account menu, whose items are gone by now, or from its address: to the menu's own button.
          if (from instanceof HTMLElement && from.isConnected && from !== document.body) from.focus();
          else focusInSidebar("[data-account]");
        }}
        onEscapeKeyDown={(e) => {
          // First out of the search, which clears itself, then out of Settings.
          if (e.target instanceof HTMLInputElement && e.target.role === "combobox" && e.target.value) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          const target = e.detail.originalEvent.target;
          if (target instanceof Element && target.closest("[data-sonner-toaster]")) e.preventDefault();
        }}
        className="flex h-full max-w-full gap-0 overflow-hidden rounded-none border-0 p-0 data-[state=closed]:zoom-out-[0.98] data-[state=open]:zoom-in-[0.98] motion-reduce:animate-none sm:max-w-full md:h-[calc(100%-3rem)] md:max-w-[calc(100%-3rem)] md:rounded-xl md:border lg:h-[calc(100%-4rem)] lg:max-w-[min(1440px,calc(100%-5.5rem))]"
      >
        <DialogTitle className="sr-only">Settings</DialogTitle>
        {shown && <Panes {...props} route={shown} />}
      </DialogContent>
    </Dialog>
  );
}

const FOCUSABLE = "input:not([type=hidden]):not(:disabled),textarea,button:not(:disabled),summary,a[href],[tabindex='0']";
const MARKED = [
  { backgroundColor: "var(--brand-soft)", boxShadow: "0 0 0 8px var(--brand-soft)", borderRadius: "4px", offset: 0 },
  { backgroundColor: "var(--brand-soft)", boxShadow: "0 0 0 8px var(--brand-soft)", borderRadius: "4px", offset: 0.6 },
  { backgroundColor: "transparent", boxShadow: "0 0 0 8px transparent", borderRadius: "4px" },
];
/**
 * Brings an option into view, puts the keyboard on its control and marks it for a moment. A section's rows, and a
 * control inside one, may still be loading: it waits for them up to 3 s, then settles for what is there.
 */
function reveal(pane: () => HTMLElement | null, { id, control }: SettingsOption) {
  const until = Date.now() + 3000;
  let timer = 0;
  const look = () => {
    const find = (name: string) => pane()?.querySelector<HTMLElement>(`[data-option~="${CSS.escape(name)}"]`);
    // Without the option itself, what says why; but not while another workspace may still bring it.
    const place = find(id) ?? (pane()?.querySelector("[aria-busy=true]") ? null : find(`${id}-else`));
    const wanted = place && (control ? place.querySelector<HTMLElement>(control) : null);
    if ((!place || (control && !wanted)) && Date.now() < until) {
      timer = window.setTimeout(look, 60);
      return;
    }
    if (!place) return;
    // Revoked keys are folded away.
    place.closest("details")?.setAttribute("open", "");
    place.scrollIntoView({ block: "center" });
    const target = wanted ?? place.querySelector<HTMLElement>(FOCUSABLE);
    if (target) target.focus({ preventScroll: true });
    else {
      place.tabIndex = -1;
      place.style.outline = "none";
      place.focus({ preventScroll: true });
    }
    place.animate(MARKED, 1800);
  };
  look();
  return () => clearTimeout(timer);
}

const NAV_ROW = "flex w-full items-center gap-2.5 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** The sections and the search on the left, the open one on the right; on a phone, one or the other. */
function Panes({ account, route, onSection, onList, onClose, onSignOut, onAdmin }: SettingsWindowProps & { route: SettingsRoute }) {
  const chosen = route.section;
  const section = chosen ?? "account";
  const settings = useSettings().data, admin = !!settings?.admin;
  const feedback = useTakesFeedback();
  const connections = useSlackConnections().data;
  const slack = connections === null ? null : (connections?.connections ?? []);
  const keys = useApiKeys().data ?? [];
  const signIns = useSignIns().data;
  // Kept while Settings is open: a new key is shown once, whatever section is open when the server answers.
  const newKey = useCreateApiKey();

  const pane = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const target = useRef<SettingsOption | null>(null);
  const [jump, setJump] = useState(0);
  const listId = useId();
  const found = query.trim() ? searchSettings(settingsOptions({ admin, feedback, slack, keys, google: !!signIns, payments: !!settings?.payments }), query) : null;
  const active = found?.[Math.min(picked, found.length - 1)];
  const activeId = active && `${listId}-${active.id}`;

  const go = (to: SettingsSection) => onSection(to, phone());
  const choose = (option: SettingsOption) => {
    target.current = option;
    if (option.section !== chosen) go(option.section);
    setJump((n) => n + 1);
  };
  // A new section starts at its top; an option starts at itself.
  const before = useRef(chosen);
  useEffect(() => {
    const option = target.current;
    if (option && option.section !== chosen) return; // Its section is on the way.
    target.current = null;
    const left = before.current;
    before.current = chosen;
    if (option?.place) return reveal(() => pane.current, option);
    if (left !== chosen || option) pane.current?.scrollTo({ top: 0 });
    // On a phone the list and the section replace each other, so the keyboard follows.
    if (option || (left !== chosen && chosen && phone())) title.current?.focus({ preventScroll: true });
    // What was found is still listed after a search, instead of the sections.
    else if (left && !chosen && phone()) (document.getElementById(`${listId}-to-${left}`) ?? search.current)?.focus();
  }, [chosen, jump, listId]);
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const onSearchKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && query) {
      e.preventDefault();
      setQuery("");
    } else if (found?.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setPicked((Math.min(picked, found.length - 1) + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length);
    } else if (active && e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      choose(active);
    }
  };

  const mark = (s: SettingsSection) => {
    const Icon = ICONS[s];
    return Icon ? (
      <Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
    ) : (
      <span aria-hidden className="-mx-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-2xs font-medium uppercase text-foreground">{account.email.slice(0, 1)}</span>
    );
  };
  const close = <Button variant="ghost" size="icon-sm" aria-label="Close settings" className="rounded-full text-muted-foreground" onClick={onClose}><X /></Button>;
  const body: Record<SettingsSection, () => ReactNode> = {
    account: () => <AccountSection account={account} admin={admin} onSignOut={onSignOut} onAdmin={onAdmin} />,
    usage: () => <UsageSection />,
    browser: () => <><Heading>Loading tabs</Heading><LoadSettings /></>,
    "api-keys": () => <ApiKeysSection newKey={newKey} />,
    slack: () => <SlackSection />,
    feedback: () => <FeedbackSection account={account} screen={route.from ?? "settings"} onBack={onClose} />,
  };
  const { name, intro } = SECTIONS[section];
  return (
    <>
      <div className={cn("min-h-0 w-full shrink-0 flex-col bg-sidebar md:flex md:w-52 md:border-r lg:w-60", chosen ? "hidden" : "flex")}>
        <div className="flex items-center justify-between py-2 pl-4 pr-2 md:hidden">
          <h2 className="text-base font-semibold">Settings</h2>
          {close}
        </div>
        <div className="relative mx-3 shrink-0 md:mx-2 md:mt-2">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={search}
            type="text"
            role="combobox"
            aria-expanded={!!found}
            aria-controls={found ? listId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-label="Search settings"
            placeholder="Search settings"
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="go"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPicked(0);
            }}
            onKeyDown={onSearchKey}
            className="h-10 w-full rounded-md border bg-background pl-9 pr-8 text-base outline-none placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring md:h-8 md:text-sm"
          />
          {query && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Clear search"
              className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
              onClick={(e) => {
                setQuery("");
                search.current?.focus();
              }}
            >
              <X />
            </Button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4 md:px-2">
          {found ? (
            <>
              <ul id={listId} role="listbox" aria-label="Settings found" className="pt-3">
                {found.map((o, i) => (
                  // The keyboard stays in the search, which points at the option.
                  <li
                    key={o.id}
                    id={`${listId}-${o.id}`}
                    role="option"
                    aria-selected={o === active}
                    onMouseMove={() => o !== active && setPicked(i)}
                    onClick={() => choose(o)}
                    className={cn(NAV_ROW, "cursor-default py-2 md:py-1.5", o === active && "bg-foreground/[0.07]")}
                  >
                    <span className="text-muted-foreground">{mark(o.section)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{o.title}</span>
                      {o.place && <span className="block truncate text-xs text-muted-foreground">{SECTIONS[o.section].name}</span>}
                    </span>
                  </li>
                ))}
              </ul>
              <p role="status" className={cn("px-2 pt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]", found.length && "sr-only")}>
                {found.length ? `${found.length} found` : `Nothing matches “${query.trim()}”.`}
              </p>
            </>
          ) : (
            <nav aria-label="Settings">
              {GROUPS.map((group) => {
                const sections = group.sections.filter((s) => (s !== "slack" || slack) && (s !== "feedback" || feedback));
                return sections.length > 0 && (
                  <div key={group.name} role="group" aria-label={group.name} className="pt-5 first:pt-4">
                    <p aria-hidden className="px-2 pb-1.5 text-xs font-medium text-muted-foreground">{group.name}</p>
                    {sections.map((s) => (
                      <button
                        key={s}
                        id={`${listId}-to-${s}`}
                        type="button"
                        aria-current={s === section ? "page" : undefined}
                        aria-label={s === "account" ? `Account, ${account.email}` : undefined}
                        onClick={() => go(s)}
                        className={cn(NAV_ROW, "h-11 font-medium text-sidebar-foreground/85 hover:bg-foreground/[0.04] md:mt-0.5 md:h-7 md:aria-[current=page]:bg-foreground/[0.07] md:aria-[current=page]:text-foreground")}
                      >
                        {mark(s)}
                        <span className="truncate">{s === "account" ? account.email : SECTIONS[s].name}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </nav>
          )}
        </div>
      </div>

      <div className={cn("relative min-w-0 flex-1 flex-col md:flex", chosen ? "flex" : "hidden")}>
        <div className="flex shrink-0 items-center justify-between py-2 pl-1 pr-2 md:absolute md:right-5 md:top-3 md:z-10 md:p-0">
          <Button variant="ghost" size="sm" className="gap-1 md:hidden" onClick={onList}><ChevronLeft />Settings</Button>
          {close}
        </div>
        <div ref={pane} key={section} data-pane role="region" aria-label={name} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto max-w-[848px] px-4 pb-16 pt-2 md:px-8 md:pb-20 md:pt-10">
            <h2 ref={title} tabIndex={-1} className="text-2xl font-bold tracking-tight outline-none">{name}</h2>
            <p className="mt-1.5 text-sm text-pretty md:text-base">{intro}</p>
            {body[section]()}
          </div>
        </div>
      </div>
    </>
  );
}

export function AccountSection({ account, admin, onSignOut, onAdmin }: Pick<SettingsWindowProps, "account" | "onSignOut" | "onAdmin"> & { admin: boolean }) {
  // Google and an emailed link come back here with the outcome in the address.
  useEffect(() => showConnectOutcome(window.location, window.history, toast, account.email), [account.email]);
  return (
    <>
      <Heading>Sign-in</Heading>
      <Row id="email" label="Email" hint={account.email} />
      <GoogleSignIn email={account.email} />
      <Row id="sign-out" label="Sign out" hint="Ends your session in this browser">
        <Button variant="outline" size="sm" onClick={onSignOut}><LogOut />Sign out</Button>
      </Row>
      {admin && (
        <>
          <Heading>Admin</Heading>
          <Row id="admin" label="What everyone’s work used, and what it cost" hint="Only accounts named in this server’s configuration see this">
            <Button variant="outline" size="sm" onClick={onAdmin}>Open admin</Button>
          </Row>
        </>
      )}
      <Heading>Your data</Heading>
      <DeleteAccount email={account.email} />
    </>
  );
}
