import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { toastLinkLimit } from "../saveLimit";
import {
  CircleAlert,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  ExternalLink,
  FileText,
  Loader2,
  Plus,
  RotateCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import { deleteLink } from "../batches";
import { useLinkContent } from "../entities";
import { useLinkDetails } from "../library";
import type { Lens, LibraryPatch, Link, LinkDetails, Tag, ContentDetails, MediaItem } from "../types";
import { canRetryPreview } from "../attention";
import { failureMessage } from "../failures";
import { cn } from "../lib/utils";
import { captionLabel, captionMenuTracks, formatTranscript, transcriptNotice, transcriptVideoId, youtubeId } from "../lib/youtube";
import { relativeTime } from "../lib/time";
import { formatPct, isStale } from "../lib/tags";
import { relatedLinks } from "../lib/related-links";
import { useSavedUrls } from "../browser/saved";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { ContentTools, ReaderAction, ReaderIndex, copyText } from "./ReaderTools";
import { RefetchDialog, type RefreshChoice } from "./RefetchDialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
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
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { TagChip, TagDot } from "./TagChip";
import { TagPicker } from "./TagPicker";
import { LensVerdict } from "./LensVerdict";
import { lensIcon } from "./Sidebar";
import { MarkdownView } from "./MarkdownView";
import { PreservedPreview } from "./PreservedPreview";
import { scrollBehavior } from "../lib/motion";

export type ReaderDraft = { version: number; text: string; transcript?: boolean; saving?: boolean; error?: string };

function MediaPreview({ item, original, onShowInContent }: { item: MediaItem; original: string; onShowInContent: () => void }) {
  const [failed, setFailed] = useState(false);
  const ocrSnippet = item.ocr_text?.replace(/\s+/g, " ").trim() || "";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium">{item.kind === "image" ? "Image" : "Video"} {item.position + 1}</span>
        <Badge variant={item.ocr_state === "failed" ? "destructive" : "secondary"}>
          {item.ocr_state === "skipped" ? "Preview" : item.ocr_state === "done" ? item.kind === "video" ? "Preview OCR" : "OCR" : item.ocr_state === "no_text" ? "No text" : item.ocr_state === "failed" ? "OCR failed" : "Pending"}
        </Badge>
      </div>
      {item.preview_url && !failed ? (
        <a href={original} target="_blank" rel="noopener noreferrer" aria-label={`Open original post for ${item.kind} ${item.position + 1}`}>
          <img src={item.preview_url} alt={`${item.kind} ${item.position + 1} preview`} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="max-h-80 w-full rounded-md object-contain bg-muted" />
        </a>
      ) : <a href={original} target="_blank" rel="noopener noreferrer" className="text-xs underline">Preview unavailable · open original</a>}
      {item.kind === "video" && <p className="text-xs text-muted-foreground">{item.ocr_state === "skipped" ? "Video preview only. Audio and frames were not analyzed." : "OCR reads this still preview only. Video motion and audio were not analyzed."}</p>}
      {item.ocr_state === "done" && item.ocr_text && <div className="rounded-md bg-muted/50 p-2 text-xs">
        <p className="font-medium">Text in preview</p>
        <p className="mt-1 line-clamp-2 break-words text-muted-foreground">{ocrSnippet}</p>
        <Button variant="link" size="xs" className="mt-1 h-auto p-0" onClick={onShowInContent}>See in content</Button>
      </div>}
      {item.ocr_state === "failed" && <p className="text-xs text-destructive">{item.ocr_error || "OCR failed"}</p>}
    </div>
  );
}

/** The details of a link whose details have not loaded: nothing to show yet, which is not the same as "none". */
const NO_DETAILS: LinkDetails = {
  evaluations: [],
  lens_results: [],
  media: [],
  hidden_related_urls: [],
  content_details: null,
  original_metadata: null,
  metadata_error: null,
  content_updated_at: null,
};

/** True once `active` has held for `ms` for this `key`: a state that is usually over by then never shows. */
function useAfter(active: boolean, ms: number, key: string) {
  const [elapsedFor, setElapsedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return setElapsedFor(null);
    const timer = setTimeout(() => setElapsedFor(key), ms);
    return () => clearTimeout(timer);
  }, [active, ms, key]);
  return active && elapsedFor === key;
}

/** How long the details may take before the panel shows a loading state, so a quick or cached read never flickers. */
export const DETAILS_SKELETON_DELAY_MS = 200;

/** The loading state for a part of the panel that comes from the link's details: two bars where its rows will go. */
export function DetailsSkeleton() {
  return (
    <div role="status" aria-label="Loading details" className="space-y-1.5">
      <Skeleton className="h-[22px] w-full" />
      <Skeleton className="h-[22px] w-2/3" />
    </div>
  );
}

/** The details could not be read. Shown once, in the first part that waits for them. */
export function DetailsError({ onRetry }: { onRetry: () => void }) {
  return (
    <p role="status" className="text-xs text-muted-foreground">
      Couldn't load the details.{" "}
      <Button variant="link" size="sm" className="h-auto px-0 text-xs" onClick={onRetry}>
        Retry
      </Button>
    </p>
  );
}

export function Inspector({
  link: row,
  draft,
  setDraft,
  tags,
  lenses,
  onClose,
  onChange,
  onDeleted,
  onRunLens,
  onOpenLens,
  onToggleTag,
  onAutoTag,
  onExtract,
  onSelectTrack,
  onRetry,
  onRetryContent,
  onSaveRelated,
  running,
  focusTags,
  jevReason,
}: {
  link: Link;
  draft?: ReaderDraft;
  setDraft: (value: ReaderDraft | undefined) => void;
  tags: Tag[];
  lenses: Lens[];
  onClose: () => void;
  onChange: (patch: LibraryPatch) => void;
  onDeleted: () => void;
  onRunLens: (lens: Lens) => void;
  onOpenLens: (lensId: string) => void;
  onToggleTag: (tagId: string) => void;
  onAutoTag: () => void;
  onExtract: () => void;
  onSelectTrack: (language: string) => void;
  onRetry: () => void;
  onRetryContent: () => void;
  onSaveRelated: (url: string) => Promise<void>;
  running?: "extract" | "preview" | "autotag" | "lens" | "query" | null;
  focusTags?: boolean;
  /** Why Auto-tag and lenses can't run (Jev not configured), or null. */
  jevReason?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [refresh, setRefresh] = useState<RefreshChoice | null>(null);
  const refetchButton = useRef<HTMLButtonElement>(null);
  const contentSection = useRef<HTMLElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [jumpToMedia, setJumpToMedia] = useState<string | null>(null);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [contentMode, setContentMode] = useState<"preview" | "markdown">(() =>
    localStorage.getItem("linklog.contentMode") === "markdown"
      ? "markdown"
      : "preview",
  );
  const [imgFailed, setImgFailed] = useState(false);
  const [selectedMedia, setSelectedMedia] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [savingUrl, setSavingUrl] = useState<string | null>(null);
  const [hidingUrl, setHidingUrl] = useState<string | null>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const contentBody = useRef<HTMLDivElement>(null);

  // The list's row, plus what only this panel shows, which loads when it opens and is kept per link.
  const detailsQuery = useLinkDetails(row.id);
  const loaded = !!detailsQuery.data;
  const failed = !loaded && detailsQuery.isError;
  const showSkeleton = useAfter(!loaded && !failed, DETAILS_SKELETON_DELAY_MS, row.id);
  const link = { ...row, ...(detailsQuery.data ?? NO_DETAILS) };
  const version = selectedVersion ?? link.content_version;
  const latest = version === link.content_version;
  const content = useLinkContent(link.id, version, !!link.content_key);
  const markdown = content.data ?? "";
  const startEditing = () => setDraft({ version, text: markdown });
  const editing = !!draft;
  const formatted = draft?.transcript ? formatTranscript(draft.text) : null;
  const blocked = link.processing || !!running || editing;

  function cancelEdit() {
    setDraft(undefined);
    contentSection.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (editing) {
      editor.current?.focus({ preventScroll: true });
      editor.current?.scrollIntoView({ block: "start" });
    }
  }, [editing]);

  function chooseVersion(next: number) {
    setSelectedVersion(next === link.content_version ? null : next);
    const panel = scrollArea.current;
    const section = contentSection.current;
    if (panel && section)
      panel.scrollTop += section.getBoundingClientRect().top - panel.getBoundingClientRect().top;
  }

  useEffect(() => {
    if (!jumpToMedia || contentMode !== "preview" || !markdown) return;
    const frame = requestAnimationFrame(() => {
      const body = contentBody.current;
      const scroller = scrollArea.current;
      if (!body || !scroller) return;
      const heading = [...(body?.querySelectorAll("h2") || [])].find((node) => node.textContent?.trim() === jumpToMedia);
      const target = heading || body;
      scroller.scrollTo({
        top: scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 56,
        behavior: scrollBehavior(),
      });
      setJumpToMedia(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpToMedia, contentMode, markdown]);

  useEffect(() => {
    if (focusTags) setPickerOpen(true);
  }, [focusTags]);

  const yt = youtubeId(link.url);
  let details: ContentDetails | null = null;
  try { details = link.content_details ? JSON.parse(link.content_details) as ContentDetails : null; } catch { /* older record */ }
  const manualTranscript = link.content_source === "manual" && !!details?.transcript;
  const selectableTracks = captionMenuTracks(details?.transcript?.tracks || []);
  const notice = details && (!link.content_key || link.content_source === "preview") ? transcriptNotice(details) : null;
  const recoveryVideo = notice ? transcriptVideoId(link.url) : null;
  const singleTrack = notice && selectableTracks.length === 1 ? selectableTracks[0] : null;
  const related = useMemo(() => loaded ? relatedLinks(markdown, link.url) : [], [loaded, markdown, link.url]);
  const hidden = new Set(link.hidden_related_urls || []);
  const visibleRelated = related.filter((item) => !hidden.has(item.url));
  const hiddenRelated = related.filter((item) => hidden.has(item.url));
  const savedUrls = useSavedUrls(related.map((item) => item.url));

  async function setRelatedHidden(url: string, shouldHide: boolean) {
    setHidingUrl(url);
    try {
      onChange(await api(`/links/${link.id}/related-links`, "PUT", { url, hidden: shouldHide }));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setHidingUrl(null);
    }
  }

  function relatedRow(item: (typeof related)[number], isHidden: boolean) {
    const isSaved = savedUrls.has(item.url);
    return <div key={item.url} className="flex items-center gap-1.5 border-b py-2.5">
      <a href={item.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${item.label}`}
        className="min-w-0 flex-1 text-[13px] font-medium hover:underline">
        <span className="block truncate">{item.label} <ExternalLink className="inline size-3" /></span>
        <span className="block truncate text-xs font-normal text-muted-foreground" title={item.url}>{item.domain}</span>
      </a>
      <ReaderAction disabled={hidingUrl === item.url} label={`${isHidden ? "Show" : "Hide"} ${item.label}`}
        onClick={() => void setRelatedHidden(item.url, !isHidden)}>
        {isHidden ? <Eye /> : <EyeOff />}
      </ReaderAction>
      {!isHidden && <Button size="sm" variant={isSaved ? "ghost" : "outline"} disabled={isSaved || savingUrl === item.url} onClick={async () => {
        setSavingUrl(item.url);
        try { await onSaveRelated(item.url); }
        catch (e) { if (!toastLinkLimit(e, { saved: 0, existing: 0, left: 1 })) toast.error((e as Error).message); }
        finally { setSavingUrl(null); }
      }}>{savingUrl === item.url ? <Loader2 className="size-3.5 animate-spin" /> : isSaved ? "Saved" : "Save"}</Button>}
    </div>;
  }

  async function setLinkTags(names: string[]) {
    try {
      onChange(await api(`/links/${link.id}`, "PATCH", { tags: names }));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  const toggleTag = (name: string) =>
    setLinkTags(
      link.tags.some((t) => t.name === name)
        ? link.tags.filter((t) => t.name !== name).map((t) => t.name)
        : [...link.tags.map((t) => t.name), name],
    );

  async function saveText(value: ReaderDraft) {
    setDraft({ ...value, saving: true });
    try {
      onChange(await api(`/links/${link.id}/content`, "PUT", { markdown: value.text, version: value.version }));
      setDraft(undefined);
      toast.success("Context saved");
    } catch (e) {
      setDraft({ ...value, error: (e as Error).message });
    }
  }

  const evaluated = [...link.evaluations]
    .map((e) => ({ e, tag: tags.find((t) => t.id === e.tag_id) }))
    .filter((x): x is { e: LinkDetails["evaluations"][0]; tag: Tag } => !!x.tag)
    .sort((a, b) => b.e.probability - a.e.probability);

  return (
    <div className="@container flex h-full min-w-0 flex-col" aria-label="Link inspector" role="region">
      <div className="flex h-12 shrink-0 items-center gap-0 border-b px-2.5 md:gap-1">
        <ReaderIndex panel={scrollArea} count={related.length} />
        <span className="flex-1" />
        <ReaderAction label="Refetch" ref={refetchButton} disabled={blocked} onClick={() => setRefresh({ scope: "full" })}>
          <RotateCw className={running === "extract" || running === "preview" ? "animate-spin" : ""} />
        </ReaderAction>
        <ReaderAction label="Copy URL" onClick={() => void copyText(link.url, "URL copied")}><Copy /></ReaderAction>
        <ReaderAction label="Open link in new tab" asChild>
          <a href={link.url} target="_blank" rel="noopener noreferrer"><ExternalLink /></a>
        </ReaderAction>
        <span className="mx-1 h-4 border-l" />
        <ReaderAction label="Close inspector" onClick={onClose}><X /></ReaderAction>
      </div>
      <div ref={scrollArea} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 [overflow-wrap:anywhere]">
        <section aria-label="Source" tabIndex={-1} className="space-y-2.5 py-4 outline-none">
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            className="flex w-full items-start gap-3 rounded-md text-left">
            {link.image && !imgFailed && !expanded &&
              <img src={link.image} alt="" referrerPolicy="no-referrer" onError={() => setImgFailed(true)}
                className="h-[62px] w-20 shrink-0 rounded-md object-cover ring-1 ring-black/10" />}
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold leading-snug tracking-tight">{link.title}</span>
              <span className="mt-1 block text-2xs text-muted-foreground">
                {link.domain} · {relativeTime(link.last_saved_at ?? link.created_at)}
                {link.content_state === "partial" && <> · <span className="text-destructive">Partial</span></>}
              </span>
            </span>
            <ChevronDown className={cn("mt-1 size-3.5 text-muted-foreground", expanded && "rotate-180")} />
          </button>
          {expanded && <>
            {yt ? (
              <iframe className="aspect-video w-full rounded-lg bg-black" src={`https://www.youtube-nocookie.com/embed/${yt}`}
                allow="accelerometer; encrypted-media; picture-in-picture" allowFullScreen loading="lazy" title={link.title} />
            ) : link.image && !imgFailed ? (
              <img src={link.image} alt="" referrerPolicy="no-referrer" onError={() => setImgFailed(true)}
                className="max-h-80 w-full rounded-lg object-contain" />
            ) : null}
            {!link.description && (!link.image || imgFailed) && !yt && <p className="text-xs text-muted-foreground">{link.url}</p>}
            {link.description && <p className="whitespace-pre-wrap text-[13px] text-muted-foreground">{link.description}</p>}
          </>}
          <div className="flex flex-wrap items-center gap-1.5">
            {link.tags.map((tag) => (
              <TagChip
                key={tag.id}
                tag={tag}
                origin={tag.origin}
                score={tag.probability ?? undefined}
                onClick={() => onToggleTag(tag.id)}
                onRemove={() =>
                  setLinkTags(
                    link.tags.filter((t) => t.id !== tag.id).map((t) => t.name),
                  )
                }
              />
            ))}
            <TagPicker
              tags={tags}
              link={link}
              evaluations={link.evaluations}
              onToggle={toggleTag}
              onCreate={(name) => setLinkTags([...link.tags.map((t) => t.name), name])}
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              trigger={
                <Button
                  variant="outline"
                  size="sm"
                  className="h-5 px-1.5 text-2xs"
                >
                  <Plus className="size-3" />
                  Add tag
                </Button>
              }
            />
          </div>
        </section>
        <section aria-label="Content" tabIndex={-1} ref={contentSection} className="-mx-1 px-1 pb-5 outline-none">
          {latest && <>
            {details?.transcript && <div className="mb-3 flex flex-col gap-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {manualTranscript ? <span>Saved manually</span> : notice ? <span role="status">{notice}</span> : <span className="text-muted-foreground">Transcript: {details.transcript.selectedLanguage || "not selected"}{details.transcript.reason === "original" ? " · original" : details.transcript.reason === "manual" ? " · selected manually" : details.transcript.reason.startsWith("english-") ? " · English fallback" : ""}</span>}
                {singleTrack ? (
                  <Button variant="outline" size="sm" className="h-auto max-w-full whitespace-normal py-1.5" disabled={blocked}
                    onClick={() => setRefresh({ scope: "full", track: { language: singleTrack.languageCode, label: captionLabel(singleTrack) } })}>
                    Use {captionLabel(singleTrack)}
                  </Button>
                ) : !!selectableTracks.length && <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button disabled={blocked} variant="outline" size="sm">Choose track</Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => setRefresh({ scope: "full", track: { language: "auto", label: "Choose original automatically" } })}>Choose original automatically</DropdownMenuItem>
                    {selectableTracks.map((track) => <DropdownMenuItem key={track.languageCode} onClick={() => setRefresh({ scope: "full", track: { language: track.languageCode, label: captionLabel(track) } })}>
                      {captionLabel(track)}
                    </DropdownMenuItem>)}
                  </DropdownMenuContent>
                </DropdownMenu>}
              </div>
            </div>}
            {recoveryVideo && !editing && <div className="mb-3 space-y-2 text-xs">
              <p>Open the video description on YouTube. If “Show transcript” is available, copy the text and paste it here.</p>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" size="sm">
                  <a href={`https://www.youtube.com/watch?v=${recoveryVideo}`} target="_blank" rel="noopener noreferrer">
                    Open YouTube <ExternalLink aria-hidden="true" />
                  </a>
                </Button>
                <Button variant="outline" size="sm" disabled={blocked} onClick={() => setDraft({ version, text: "", transcript: true })}>Paste transcript</Button>
              </div>
            </div>}
            {!!link.metadata_evaluated && <p className="mb-3 text-xs text-muted-foreground">An existing evaluation used metadata (the saved title and description). Extracting content later does not rerun that evaluation.</p>}
            {link.content_source === "preview" && link.content_key && <div role="status" className="mb-3 flex flex-col gap-1 rounded-md bg-muted/50 p-2 text-xs">
              <span className="font-medium">Metadata available as content</span>
              <span className="text-muted-foreground">{notice
                ? "Only the available metadata is saved for evaluation."
                : `The available title and description are saved for evaluation because the page content couldn't be extracted${link.content_error ? `: ${link.content_error}` : "."}`}</span>
              <Button variant="outline" size="sm" className="mt-1 self-start" disabled={blocked} onClick={() => setRefresh({ scope: "content" })}>Retry getting content</Button>
            </div>}
            {!manualTranscript && details?.transcript?.selectedLanguage && details.transcript.reason.startsWith("english-") && (
              <p className="mb-3 text-xs text-muted-foreground">
                {details.transcript.reason === "english-original-unknown"
                  ? "English transcript saved. The video's original language could not be confirmed."
                  : "English transcript saved. Captions in the original language were unavailable."}
                {selectableTracks.length > 1 && " You can choose another available track above."}
              </p>
            )}
            {!notice && !manualTranscript && link.content_source !== "preview" && (link.content_state === "partial" || (details?.issues.length || 0) > 0) && <div role="status" className="mb-3 flex flex-col gap-1 rounded-md bg-muted/50 p-2 text-xs">
              <span className="font-medium">Extraction incomplete</span>
              {details?.issues.map((issue, i) => <span key={i} className="text-muted-foreground">{issue}</span>)}
              <Button variant="outline" size="sm" className="mt-1 self-start" disabled={blocked} onClick={() => setRefresh({ scope: "full" })}>Retry extraction</Button>
            </div>}
            {link.content_key && link.content_error && link.content_state !== "queued" && link.content_source !== "preview" && (manualTranscript || !details?.issues.includes(link.content_error)) && <p role="alert" className="mb-3 text-xs text-destructive">Last extraction failed, showing the previous version: {link.content_error}</p>}
            {!editing && !!link.media?.length && <div className="mb-4 flex flex-col gap-2" aria-label="Post media">
              <p className="text-xs text-muted-foreground">{link.media.length} media · {link.media.filter((item) => item.ocr_state === "done").length} with OCR</p>
              {link.media.length > 1 && <div className="grid grid-cols-5 gap-1.5" aria-label="Media in post order">
                {link.media.map((item, index) => <button key={item.media_key} type="button" aria-label={`Show ${item.kind} ${item.position + 1}`} aria-pressed={selectedMedia === index} onClick={() => setSelectedMedia(index)} className={cn("relative aspect-square overflow-hidden rounded-md bg-muted ring-1 ring-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", selectedMedia === index && "ring-2 ring-ring")}>
                  {item.preview_url && <img src={item.preview_url} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-full object-cover" />}
                  <span className="absolute bottom-0 inset-x-0 bg-background/85 px-1 text-[10px]">{item.kind === "video" ? "Video" : "Image"} {item.position + 1}</span>
                </button>)}
              </div>}
              <MediaPreview key={link.media[selectedMedia]?.media_key || link.media[0]!.media_key} item={link.media[selectedMedia] || link.media[0]!} original={link.url} onShowInContent={() => {
                const item = link.media?.[selectedMedia] || link.media?.[0];
                if (!item) return;
                setContentMode("preview");
                setJumpToMedia(`${item.kind === "image" ? "Image" : "Video"} ${item.position + 1}`);
              }} />
            </div>}
          </>}
          {draft ? (
            <div className="space-y-2">
              <div className="sticky top-0 z-10 flex flex-wrap items-center gap-1.5 border-y bg-background py-2">
                <span className="mr-auto text-xs font-medium">{draft.transcript ? "Review transcript" : `Edit v${draft.version} Markdown`}</span>
                <Button variant="ghost" size="sm" disabled={draft.saving} onClick={() => fileInput.current?.click()}>Open file…</Button>
                <input ref={fileInput} type="file" accept=".txt,.md,.srt,.vtt" className="hidden" onChange={async (event) => {
                  const input = event.currentTarget;
                  const file = input.files?.[0];
                  if (!file) return;
                  if (file.size > 2000000) return void toast.error("The file exceeds 2 MB.");
                  const text = await file.text();
                  if (input.isConnected && !input.disabled && editor.current?.value === draft.text) setDraft({ ...draft, text });
                }} disabled={draft.saving} />
                <Button variant="ghost" size="sm" disabled={draft.saving} onClick={cancelEdit}>Cancel</Button>
                <Button size="sm" disabled={draft.saving || !draft.text.trim() || link.processing || draft.version !== link.content_version}
                  onClick={() => void saveText(draft)}>Save</Button>
              </div>
              {draft.version !== link.content_version && <p role="alert" className="text-xs text-destructive">
                A newer version is available. Copy your draft before cancelling to review it.
              </p>}
              {draft.transcript && <p className="text-xs text-muted-foreground">Paste the transcript or open a subtitle file. Save creates a new version.</p>}
              {formatted && <Button variant="outline" size="sm" disabled={draft.saving} onClick={() => setDraft({ ...draft, text: formatted })}>Format timestamps</Button>}
              <Textarea ref={editor} aria-label={draft.transcript ? "Transcript text" : `Edit v${draft.version} Markdown`} className="min-h-64 scroll-mt-20" value={draft.text}
                maxLength={500000} readOnly={draft.saving} onChange={(event) => setDraft({ ...draft, text: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                    event.stopPropagation();
                    if (!draft.saving) cancelEdit();
                  }
                }} />
              {draft.error && <p role="alert" className="text-xs text-destructive">{draft.error}</p>}
            </div>
            ) : link.content_state === "missing" && !link.content_key ? (
              <div className="rounded-lg border border-dashed p-6 text-center">
                <FileText className="mx-auto size-5 text-muted-foreground" />
                <p className="mt-2 text-[13px] font-medium">No context yet</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Extract the page text so it can be auto-tagged and searched.
                </p>
                <div className="mt-3 flex justify-center gap-2">
                  <Button size="sm" disabled={blocked} onClick={() => setRefresh({ scope: "full" })}>
                    Extract context
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={blocked} onClick={startEditing}
                  >
                    Paste text
                  </Button>
                </div>
              </div>
            ) : link.content_state === "queued" && !link.content_key ? (
              <div className="space-y-2">
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" />
                  Extracting…
                </p>
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-5/6" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            ) : link.content_state === "failed" && !link.content_key ? (
              <div className="rounded-lg border border-dashed p-6 text-center">
                <CircleAlert className="mx-auto size-5 text-destructive" />
                {!notice && <p className="mt-2 text-xs text-destructive">{link.content_error}</p>}
                <div className="mt-3 flex justify-center gap-2">
                  <Button size="sm" variant="outline" disabled={blocked} onClick={() => setRefresh({ scope: "content" })}>
                    Retry
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={blocked} onClick={startEditing}
                  >
                    Paste text
                  </Button>
                </div>
              </div>
            ) : (
              <div>
                {link.content_state === "queued" && <p className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Updating extraction… showing saved content</p>}
                <ContentTools link={link} version={version} selectVersion={chooseVersion} mode={contentMode}
                  setMode={setContentMode} markdown={content.data} edit={startEditing} />
                {!latest && <p className="mt-2 text-xs text-muted-foreground">Read-only · Analysis and details refer to v{link.content_version}.</p>}
                <div className="pt-2 [&>div]:text-sm [&>div]:leading-[1.75] [&_p]:my-3 [&_h2]:mt-6 [&_h2]:text-base!">
                  {content.isError ? <Button variant="outline" size="sm" onClick={() => void content.refetch()}>Retry loading v{version}</Button> :
                  content.isPending ? <Skeleton className="mt-3 h-20" /> : contentMode === "markdown" ? (
                    <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 font-mono text-xs leading-5">
                      {markdown}
                    </pre>
                  ) : (
                    <MarkdownView
                      ref={contentBody}
                      markdown={markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")}
                    />
                  )}
                </div>
              </div>
            )}
        </section>
        <section tabIndex={-1} aria-label="Links" className="border-t py-5 outline-none">
          <div className="mb-3 flex items-baseline justify-between gap-4">
            <h2 className="text-base font-semibold">Links</h2>
            <span className="truncate text-xs text-muted-foreground">{related.length} found{related[0] && ` · ${related[0].label}`}</span>
          </div>
            {related.length ? (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">Found in the selected version.</p>
                {visibleRelated.length ? visibleRelated.map((item) => relatedRow(item, false)) : <p className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">All found links are hidden.</p>}
                {!!hiddenRelated.length && <Collapsible open={hiddenOpen} onOpenChange={setHiddenOpen} className="pt-3">
                  <CollapsibleTrigger asChild>
                    <Button variant="ghost" size="sm" className="w-full justify-between" aria-label={`${hiddenOpen ? "Collapse" : "Expand"} hidden links`}>
                      Hidden links ({hiddenRelated.length}) <ChevronDown className={cn("size-3.5 transition-transform", hiddenOpen && "rotate-180")} />
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="space-y-1.5 pt-2">
                    {hiddenRelated.map((item) => relatedRow(item, true))}
                  </CollapsibleContent>
                </Collapsible>}
              </div>
            ) : <div className="rounded-lg border border-dashed p-5 text-center text-xs text-muted-foreground">{link.content_key ? "No links found in the saved content." : "Extract the content to find links inside it."}</div>}
        </section>
        <section tabIndex={-1} aria-label="Analysis" className="space-y-4 border-t py-5 outline-none">
          <div className="flex items-baseline justify-between gap-4">
            <h2 className="text-base font-semibold">Analysis</h2>
            {loaded && <span className="truncate text-xs text-muted-foreground">
              {evaluated.length} tags evaluated · {link.lens_results.length} lens results
            </span>}
          </div>
            <section>
              <div className="flex items-center gap-2">
                <h3 className="text-[13px] font-semibold">
                  Auto-tag
                </h3>
                <div className="ml-auto flex items-center gap-2">
                  {loaded && !evaluated.length && (
                    <span className="text-2xs text-muted-foreground">
                      Not auto-tagged yet.
                    </span>
                  )}
                  {running === "autotag" ? (
                    <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                      <Loader2 className="size-3 animate-spin" />
                      Tagging…
                    </span>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 gap-1 px-2 text-2xs"
                            disabled={!!jevReason}
                            onClick={onAutoTag}
                          >
                            <Sparkles className="size-3" />
                            Re-evaluate
                          </Button>
                        </span>
                      </TooltipTrigger>
                      {jevReason && <TooltipContent>{jevReason}</TooltipContent>}
                    </Tooltip>
                  )}
                </div>
              </div>
              {!loaded && (
                <div className="mt-1.5">
                  {failed ? <DetailsError onRetry={() => void detailsQuery.refetch()} /> : showSkeleton && <DetailsSkeleton />}
                </div>
              )}
              {!!evaluated.length && (
                <div className="mt-1.5 space-y-1">
                  {evaluated.map(({ e, tag }) => (
                    <Tooltip key={tag.id}>
                      <TooltipTrigger asChild>
                        <div className="flex h-[22px] cursor-default items-center gap-2">
                          <TagDot name={tag.name} />
                          <button
                            className="min-w-0 truncate text-xs hover:underline"
                            onClick={() => onToggleTag(tag.id)}
                          >
                            {tag.name}
                          </button>
                          <span className="flex-1" />
                          <span className="relative h-[3px] w-10 rounded-full bg-muted">
                            <span
                              className={cn(
                                "absolute inset-y-0 left-0 rounded-full",
                                e.probability >= e.threshold
                                  ? "bg-brand"
                                  : "bg-muted-foreground/40",
                              )}
                              style={{ width: `${e.probability * 100}%` }}
                            />
                            <span
                              className="absolute inset-y-0 w-px bg-foreground/30"
                              style={{ left: `${e.threshold * 100}%` }}
                            />
                          </span>
                          <span className="w-8 text-right text-2xs tabular text-muted-foreground">
                            {formatPct(e.probability)}
                          </span>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent>
                        Evaluated {relativeTime(e.evaluated_at)} with {e.model}
                        {isStale(e, tag, link) &&
                          " · Tag definition changed since"}
                      </TooltipContent>
                    </Tooltip>
                  ))}
                </div>
              )}
            </section>
            <section>
              <h3 className="text-[13px] font-semibold">
                Lenses
              </h3>
              <div className="mt-1.5 space-y-1.5">
                {showSkeleton && <DetailsSkeleton />}
                {link.lens_results.map((r) => {
                  const lens = lenses.find((l) => l.id === r.lens_id);
                  if (!lens) return null;
                  const icon = lensIcon(
                    lens.type,
                    "size-3.5 shrink-0 text-muted-foreground",
                  );
                  const stale =
                    r.lens_version < lens.version ||
                    r.content_version < link.content_version;
                  return (
                    <div key={r.lens_id} className="group/lens">
                      <div className="flex items-center gap-2">
                        {icon}
                        <button
                          className="min-w-0 flex-1 truncate text-left text-xs hover:underline"
                          onClick={() => onOpenLens(lens.id)}
                        >
                          {lens.name}
                        </button>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span
                              className={cn(
                                "shrink-0 text-2xs text-muted-foreground",
                                stale && "underline decoration-dotted",
                              )}
                            >
                              {relativeTime(r.evaluated_at)}
                            </span>
                          </TooltipTrigger>
                          {stale && (
                            <TooltipContent>
                              Computed with an older version of the lens/content
                            </TooltipContent>
                          )}
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="md:opacity-0 md:group-hover/lens:opacity-100 md:group-focus-within/lens:opacity-100">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label="Run again"
                                disabled={!!jevReason}
                                onClick={() => onRunLens(lens)}
                              >
                                <RotateCw className="size-3" />
                              </Button>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent>{jevReason ?? "Run again"}</TooltipContent>
                        </Tooltip>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="md:opacity-0 md:group-hover/lens:opacity-100 md:group-focus-within/lens:opacity-100"
                          aria-label={`Remove ${lens.name} result`}
                          onClick={async () => {
                            try {
                              onChange(
                                await api<LibraryPatch>(
                                  `/links/${link.id}/lenses/${lens.id}`,
                                  "DELETE",
                                ),
                              );
                              toast.success("Result removed");
                            } catch (e) {
                              toast.error((e as Error).message);
                            }
                          }}
                        >
                          <X className="size-3" />
                        </Button>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1 pl-[22px]">
                        <LensVerdict lens={lens} result={r} size="md" />
                      </div>
                    </div>
                  );
                })}
                {loaded && !link.lens_results.length && (
                  <p className="text-xs text-muted-foreground">
                    No lenses applied yet.
                  </p>
                )}
              </div>
            </section>
        </section>
        <section tabIndex={-1} aria-label="Details" className="min-h-full border-t py-5 outline-none">
          <div className="mb-3 flex items-baseline justify-between gap-4">
            <h2 className="text-base font-semibold">Details</h2>
            <span className="truncate text-xs text-muted-foreground">{link.domain} · Saved {relativeTime(link.last_saved_at ?? link.created_at)}</span>
          </div>
            <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-y-2 text-xs">
              <dt className="text-muted-foreground">Original URL</dt>
              <dd className="min-w-0">
                <button
                  className="block w-full truncate text-left underline underline-offset-2" title="Copy original URL"
                  onClick={() => void copyText(link.original_url, "Original URL copied")}
                >
                  {link.original_url}
                </button>
              </dd>
              {link.url !== link.original_url && (
                <>
                  <dt className="text-muted-foreground">Resolved URL</dt>
                  <dd className="min-w-0 truncate">{link.url}</dd>
                </>
              )}
              <dt className="text-muted-foreground">Domain</dt>
              <dd>{link.domain}</dd>
              <dt className="text-muted-foreground">First saved</dt>
              <dd>{new Date(link.created_at).toLocaleString()}</dd>
              {link.last_saved_at && link.last_saved_at !== link.created_at && <>
                <dt className="text-muted-foreground">Last saved</dt>
                <dd>{new Date(link.last_saved_at).toLocaleString()}</dd>
              </>}
              <dt className="text-muted-foreground">Preview</dt>
              <dd>
                {link.previewing
                  ? "Fetching…"
                  : link.status === "ready"
                    ? "Ready"
                    : link.status === "pending"
                      ? "Not fetched yet"
                    : `Failed${link.preview_reason ? ` · ${failureMessage(link.preview_reason)}` : ""}`}
                {canRetryPreview(link) && (
                  <>
                    {" · "}
                    <button
                      className="underline underline-offset-2"
                      disabled={blocked} onClick={() => setRefresh({ scope: "preview" })}
                    >
                      {link.status === "failed" ? "Retry" : "Fetch"}
                    </button>
                  </>
                )}
              </dd>
              <dt className="text-muted-foreground">Content</dt>
              <dd>
                {link.content_state} · v{link.content_version}
                {latest && markdown ? ` · ${markdown.length.toLocaleString()} chars` : ""}
              </dd>
              {link.content_updated_at && <>
                <dt className="text-muted-foreground">Updated</dt>
                <dd>{relativeTime(link.content_updated_at)}</dd>
              </>}
            </dl>
            {link.metadata_error && <p className="mt-3 text-xs text-muted-foreground" role="status">{link.metadata_error}</p>}
            <PreservedPreview value={link.original_metadata} />
          <Button variant="ghost" size="sm" className="mt-5 text-destructive" onClick={() => setConfirmDelete(true)}>
            <Trash2 /> Delete link
          </Button>
        </section>
      </div>
      <RefetchDialog link={link} choice={refresh} change={setRefresh} restoreFocus={() => {
        const button = refetchButton.current;
        (button?.disabled ? contentSection.current : button)?.focus({ preventScroll: true });
      }}
        confirm={({ scope, track }) => {
          if (track) onSelectTrack(track.language);
          else if (scope === "preview") onRetry();
          else if (scope === "content") onRetryContent();
          else onExtract();
        }} />
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this link?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block truncate">{link.title}</span>
              All saved versions will be deleted. Anything still processing it is cancelled. This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                try {
                  const { patch, note } = await deleteLink(link.id);
                  onChange(patch);
                  toast.success("Link deleted", { description: note });
                  onDeleted();
                } catch (e) {
                  toast.error((e as Error).message);
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
