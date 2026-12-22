import type { Link } from "../types";
import { canRetryPreview } from "../attention";
import { isPublicPost } from "../post-url";
import { Button } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

const scopes = {
  full: {
    name: "Refresh preview & content",
    detail: "Resolve the original URL, refresh the title, description, image and favicon, then extract the text.",
  },
  preview: {
    name: "Fetch preview only",
    detail: "Update the resolved URL, title, description, image and favicon when available. Keep the saved text.",
  },
  content: {
    name: "Retry content only",
    detail: "Use the last resolved URL. Skip the preview fetch. Extraction can still fill missing display fields.",
  },
};

export type RefreshChoice = { scope: keyof typeof scopes; track?: { language: string; label: string } };

export function RefetchDialog({ link, choice, change, confirm, restoreFocus }: {
  link: Link;
  choice: RefreshChoice | null;
  change: (value: RefreshChoice | null) => void;
  confirm: (value: RefreshChoice) => void;
  restoreFocus: () => void;
}) {
  const { scope, track } = choice ?? { scope: "full" };
  const options: (keyof typeof scopes)[] = ["full"];
  if (!track && canRetryPreview(link)) options.push("preview");
  if (!track && (link.content_source === "preview" || link.content_state === "failed" || link.attention_kind === "content"))
    options.push("content");
  return (
    <Dialog open={!!choice} onOpenChange={(open) => { if (!open) change(null); }}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto p-5 text-xs leading-relaxed [overflow-wrap:anywhere] sm:max-w-md"
        onCloseAutoFocus={(event) => { event.preventDefault(); restoreFocus(); }}>
        <DialogHeader className="pr-4 text-left">
          <DialogTitle>Refetch from {link.domain}</DialogTitle>
          <DialogDescription className="line-clamp-2">{link.title}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          {options.map((key) => (
            <label key={key} className="flex gap-2 rounded-lg border p-2.5 has-checked:border-foreground/40 has-checked:bg-muted/50">
              {options.length > 1 && <input className="mt-1 self-start accent-foreground" type="radio" name="scope" checked={key === scope} onChange={() => change({ scope: key })} />}
              <span>
                <span className="block text-[13px] font-medium">{scopes[key].name}</span>
                <span className="text-muted-foreground">{scopes[key].detail}</span>
              </span>
            </label>
          ))}
          {track && <p>Transcript · {track.label}</p>}
        </div>
        {scope !== "preview" && link.content_key && <p>
          Replaces v{link.content_version} on success, including manual edits. Links come from the new Markdown.
          Failed extraction keeps the saved text.
        </p>}
        <p>Original URL, first captured preview, tags and lens results stay. Analysis won’t rerun.</p>
        {scope !== "preview" && <p className="rounded-md bg-amber-500/15 p-2">
          {isPublicPost(link.url) ? "Reading text in images may incur charges." : "Browser rendering or image recognition may incur charges."}
        </p>}
        <DialogFooter>
          <DialogClose asChild><Button variant="ghost">Cancel</Button></DialogClose>
          <Button disabled={link.processing || !options.includes(scope)} onClick={() => {
            if (choice) confirm(choice);
            change(null);
          }}>{scopes[scope].name}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
