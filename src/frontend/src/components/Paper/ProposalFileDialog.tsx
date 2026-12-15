import { useQueryClient } from "@tanstack/react-query"
import { useBlocker } from "@tanstack/react-router"
import { FilePenLine, FileText, Loader2, Sparkles } from "lucide-react"
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type { PaperSourceVersionResponse } from "@/client"
import ArtifactCodeEditor from "@/components/AutoResearch/ArtifactCodeEditor"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { usePaperServices } from "@/hooks/paperServices"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import {
  paperSourceFileOptions,
  paperWorkspaceKeys,
  usePaperSourceFile,
  useUpdatePaperSourceFile,
} from "@/hooks/usePapers"
import {
  type AnnotationAgentRequest,
  annotationTargetState,
  useProposalAnnotations,
} from "@/hooks/useProposalAnnotations"
import type { AnnotationDraftItem } from "@/lib/proposalAnnotations"
import {
  proposalSelectionRange,
  readProposalTextSelection,
} from "@/lib/proposalTextSelection"
import { cn } from "@/lib/utils"
import { PaperRegionProvider } from "./PaperRegionWorkbench"
import ProposalChapterAIPanel, {
  type ChapterSelection,
  type ChapterTargetRequest,
} from "./ProposalChapterAIPanel"
import {
  type ChapterReviewProps,
  ProposalReaderReview,
} from "./ProposalChapterReview"
import {
  ProposalFileDownload,
  proposalReferenceKind,
  ReferencePreview,
} from "./ProposalReferences"
import "./ProposalAnnotations.css"

const pendingLocations = new Map<string, AnnotationDraftItem>()
const pendingRetargets = new Map<string, AnnotationDraftItem>()

export type ProposalFileTarget = {
  workspaceId: string
  path: string
  versionId: string
  hash: string
}

/** Read, manually edit, or request an exact-scoped suggestion for one saved chapter. */
export default function ProposalFileDialog({
  target,
  activeSource,
  chapterReview,
  samplePassages,
  onClose,
  onOpenFile,
  onRequestAgent,
  onRestoreFocus,
}: {
  target: ProposalFileTarget
  activeSource?: PaperSourceVersionResponse
  chapterReview?: ChapterReviewProps
  samplePassages?: readonly { quote: string; instruction: string }[]
  onClose: () => void
  onOpenFile: (path: string) => void
  onRequestAgent: (request: AnnotationAgentRequest) => void
  onRestoreFocus: () => void
}) {
  const { t, i18n } = useTranslation()
  const { local } = usePaperServices()
  const queryClient = useQueryClient()
  const [, copy] = useCopyToClipboard()
  const { path, workspaceId } = target
  const annotations = useProposalAnnotations(workspaceId)
  const [retarget, setRetarget] = useState<AnnotationDraftItem | null>(() => {
    const item = pendingRetargets.get(workspaceId)
    return item?.path === path ? item : null
  })
  const highlightName = `proposal-annotations-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`
  const shell = useRef<HTMLDivElement>(null)
  const readingTrack = useRef<HTMLDivElement>(null)
  const layoutChrome = useRef<number | null>(null)
  const [readingLayout, setReadingLayout] = useState<{
    outer: number
    track: number
    panel: number
    gap: number
    side: boolean
  } | null>(null)
  const [baseline, setBaseline] = useState(target)
  const [draft, setDraft] = useState<{
    initial: string
    content: string
  } | null>(null)
  const manualDraft = useRef(draft)
  manualDraft.current = draft
  const [view, setView] = useState<"preview" | "source">("preview")
  const [error, setError] = useState<"conflict" | "save" | null>(null)
  const inFlight = useRef(false)
  const aiInFlight = useRef(false)
  const [aiPending, setAIPending] = useState(false)
  const [aiOpen, setAIOpen] = useState(false)
  const [aiTarget, setAITarget] = useState<ChapterTargetRequest>({
    id: crypto.randomUUID(),
  })
  const readingKey = `${baseline.versionId}:${baseline.hash}:${view}`
  const [selectionState, setSelectionState] = useState<{
    key: string
    selected: ChapterSelection | null
    unsupported: boolean
  } | null>(null)
  const selected =
    selectionState?.key === readingKey ? selectionState.selected : null
  const unsupported =
    selectionState?.key === readingKey && selectionState.unsupported
  const reading = useRef<HTMLDivElement>(null)
  const conversationFocus = useRef(false)
  const updateFile = useUpdatePaperSourceFile(workspaceId)
  const kind = proposalReferenceKind(path)
  const isText = kind === "markdown" || kind === "text"
  const source = usePaperSourceFile(
    baseline.versionId,
    isText ? path : null,
    baseline.hash,
  )
  const dirty = Boolean(draft && draft.initial !== draft.content)
  const changed =
    !activeSource ||
    activeSource.id !== baseline.versionId ||
    activeSource.content_hash !== baseline.hash
  const conflict = error === "conflict" || (dirty && changed)
  const removed = Boolean(activeSource && !activeSource.manifest.includes(path))
  const saving = updateFile.isPending
  const busy = saving || aiPending
  const discard = () =>
    !dirty || window.confirm(t("autoResearch.arl.files.edit.discardConfirm"))
  const savedContent = source.data?.content

  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening and closing recheck mounted geometry against the retained reading baseline.
  useLayoutEffect(() => {
    const measure = (resizing = false) => {
      const dialog = shell.current
      const track = readingTrack.current
      if (!dialog || !track) return
      const viewport = window.visualViewport?.width ?? window.innerWidth
      const rem =
        Number.parseFloat(
          getComputedStyle(document.documentElement).fontSize,
        ) || 16
      if (layoutChrome.current === null)
        layoutChrome.current = dialog.offsetWidth - track.offsetWidth
      const outer = resizing
        ? Math.min(64 * rem, viewport - 16)
        : (readingLayout?.outer ?? dialog.offsetWidth)
      const panel = 23 * rem
      const gap = 0.75 * rem
      const next = {
        outer,
        track: Math.max(0, outer - layoutChrome.current),
        panel,
        gap,
        side: outer + panel + gap <= viewport - 16,
      }
      setReadingLayout((previous) =>
        previous &&
        Object.keys(next).every(
          (key) =>
            previous[key as keyof typeof next] ===
            next[key as keyof typeof next],
        )
          ? previous
          : next,
      )
    }
    measure()
    const resize = () => measure(true)
    window.addEventListener("resize", resize)
    window.visualViewport?.addEventListener("resize", resize)
    return () => {
      window.removeEventListener("resize", resize)
      window.visualViewport?.removeEventListener("resize", resize)
    }
  }, [aiOpen, readingLayout?.outer])

  useBlocker({
    disabled: !dirty && !busy,
    enableBeforeUnload: dirty || busy,
    shouldBlockFn: () => inFlight.current || aiInFlight.current || !discard(),
  })

  const captureSelection = useCallback(() => {
    const root = reading.current
    const selection = window.getSelection()
    if (
      !root ||
      !selection?.anchorNode ||
      !selection.focusNode ||
      !root.contains(selection.anchorNode) ||
      !root.contains(selection.focusNode)
    )
      return
    if (selection.isCollapsed) {
      setSelectionState(null)
      return
    }
    if (savedContent === undefined || dirty || changed || view !== "preview")
      return
    const result = readProposalTextSelection(root, savedContent, selection)
    setSelectionState({
      key: readingKey,
      selected: result,
      unsupported: !result,
    })
  }, [savedContent, dirty, changed, view, readingKey])
  useEffect(() => {
    document.addEventListener("selectionchange", captureSelection)
    return () =>
      document.removeEventListener("selectionchange", captureSelection)
  }, [captureSelection])
  const openAI = (passage?: ChapterSelection, instruction?: string) => {
    if (saving) return
    if (passage && (dirty || changed || removed || !source.data)) return
    setAITarget({
      id: crypto.randomUUID(),
      selected: passage,
      instruction,
      ...(passage && retarget?.path === path
        ? { annotationId: retarget.id }
        : {}),
    })
    if (passage && retarget?.path === path) {
      pendingRetargets.delete(workspaceId)
      setRetarget(null)
    }
    setView("preview")
    setAIOpen(true)
  }
  const closeAI = () => {
    if (aiInFlight.current) return
    setAIOpen(false)
  }
  const requestRetarget = (item: AnnotationDraftItem) => {
    if (
      inFlight.current ||
      aiInFlight.current ||
      dirty ||
      !activeSource ||
      removed
    )
      return
    pendingRetargets.set(workspaceId, item)
    if (item.path !== path) {
      onOpenFile(item.path)
      return
    }
    setRetarget(item)
    setSelectionState(null)
    setView("preview")
    setAIOpen(false)
    reload()
  }
  const locate = useCallback(
    (item: AnnotationDraftItem) => {
      if (inFlight.current || dirty) return false
      if (item.path !== path) {
        if (aiInFlight.current) return false
        pendingLocations.set(workspaceId, item)
        onOpenFile(item.path)
        return true
      }
      const root = reading.current
      const scroll = root?.querySelector<HTMLElement>(
        "[data-proposal-reading-scroll]",
      )
      if (
        !root ||
        !scroll ||
        savedContent === undefined ||
        changed ||
        view !== "preview" ||
        annotationTargetState(item, annotations.regions) !== "current"
      )
        return false
      const range = item.selection
        ? proposalSelectionRange(root, savedContent, item.selection)
        : null
      if (item.selection && !range) return false
      setAIOpen(false)
      if (range) {
        const rect = range.getBoundingClientRect()
        scroll.scrollTop +=
          rect.top -
          scroll.getBoundingClientRect().top -
          scroll.clientHeight / 3
      } else scroll.scrollTop = 0
      return true
    },
    [
      path,
      workspaceId,
      savedContent,
      changed,
      dirty,
      view,
      annotations.regions,
      onOpenFile,
    ],
  )
  useEffect(() => {
    const item = pendingLocations.get(workspaceId)
    if (item?.path === path && locate(item))
      pendingLocations.delete(workspaceId)
  }, [workspaceId, path, locate])
  useEffect(() => {
    const root = reading.current
    const registry =
      typeof CSS !== "undefined" && "highlights" in CSS
        ? CSS.highlights
        : undefined
    if (
      !root ||
      !registry ||
      typeof Highlight === "undefined" ||
      savedContent === undefined ||
      view !== "preview" ||
      changed ||
      dirty
    )
      return
    const ranges = annotations.draft.items.flatMap((item) => {
      if (
        item.path !== path ||
        !item.selection ||
        annotationTargetState(item, annotations.regions) !== "current"
      )
        return []
      const range = proposalSelectionRange(root, savedContent, item.selection)
      return range ? [range] : []
    })
    if (!ranges.length) return
    const highlight = new Highlight(...ranges)
    registry.set(highlightName, highlight)
    return () => {
      if (registry.get(highlightName) === highlight)
        registry.delete(highlightName)
    }
  }, [
    annotations.draft.items,
    annotations.regions,
    highlightName,
    savedContent,
    path,
    view,
    changed,
    dirty,
  ])
  const save = async () => {
    if (inFlight.current || aiInFlight.current || !draft || !dirty || conflict)
      return
    inFlight.current = true
    try {
      const revision = await updateFile.mutateAsync({
        sourceVersionId: baseline.versionId,
        body: { path, content: draft.content },
      })
      queryClient.setQueryData(
        paperSourceFileOptions(revision.id, path, revision.content_hash)
          .queryKey,
        { source_version_id: revision.id, path, content: draft.content },
      )
      setBaseline({
        ...baseline,
        versionId: revision.id,
        hash: revision.content_hash,
      })
      setDraft({ initial: draft.content, content: draft.content })
      setError(null)
    } catch (cause) {
      setError(
        (cause as { status?: number })?.status === 409 ? "conflict" : "save",
      )
    } finally {
      inFlight.current = false
    }
  }
  const reload = () => {
    if (
      inFlight.current ||
      aiInFlight.current ||
      !activeSource ||
      removed ||
      !discard()
    )
      return
    setBaseline({
      ...baseline,
      versionId: activeSource.id,
      hash: activeSource.content_hash,
    })
    setDraft(null)
    setError(null)
    setView("preview")
    if (!changed) void source.refetch()
  }
  const leave = () => {
    if (!inFlight.current && !aiInFlight.current && discard()) onClose()
  }
  const approved = (resetTarget: boolean) => {
    const workspace = queryClient.getQueryData<{
      active_source_version_id: string
      source_versions: PaperSourceVersionResponse[]
    }>(paperWorkspaceKeys.detail(workspaceId))
    const latest =
      workspace?.source_versions.find(
        (item) => item.id === workspace.active_source_version_id,
      ) ?? activeSource
    const currentDraft = manualDraft.current
    const hasManualChanges = Boolean(
      currentDraft && currentDraft.initial !== currentDraft.content,
    )
    if (!hasManualChanges && latest?.manifest.includes(path)) {
      setBaseline({
        ...baseline,
        versionId: latest.id,
        hash: latest.content_hash,
      })
      setDraft(null)
      setError(null)
      setView("preview")
      if (latest.id === baseline.versionId) void source.refetch()
    }
    setSelectionState(null)
    if (resetTarget) setAITarget({ id: crypto.randomUUID() })
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) leave()
      }}
    >
      <DialogContent
        contentRef={shell}
        data-testid="proposal-file-dialog"
        data-annotation-layout={
          !aiOpen ? "closed" : readingLayout?.side ? "side" : "overlay"
        }
        className="proposal-annotation-dialog flex h-[min(85dvh,54rem)] w-[calc(100%-1rem)] max-w-none flex-col gap-3 sm:max-w-5xl"
        style={
          readingLayout
            ? {
                width:
                  readingLayout.outer +
                  (aiOpen && readingLayout.side
                    ? readingLayout.panel + readingLayout.gap
                    : 0),
                maxWidth: "none",
              }
            : undefined
        }
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          requestAnimationFrame(() => {
            if (
              document.querySelector(
                '[data-testid="proposal-file-dialog"][data-state="open"]',
              )
            )
              return
            if (conversationFocus.current)
              document
                .querySelector<HTMLElement>(".agent-history")
                ?.focus({ preventScroll: true })
            else onRestoreFocus()
          })
        }}
      >
        <style>{`::highlight(${highlightName}) { background-color: color-mix(in srgb, var(--primary) 20%, transparent); }`}</style>
        <DialogHeader className="min-w-0 shrink-0 pr-8">
          <DialogTitle className="truncate">
            {chapterReview?.chapters.find((chapter) => chapter.path === path)
              ?.title ?? path.split("/").pop()}
          </DialogTitle>
          <DialogDescription className="truncate" title={path}>
            {path}
          </DialogDescription>
        </DialogHeader>
        {(conflict || removed || error === "save") && (
          <div
            role="alert"
            aria-busy={saving}
            className="flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm aria-busy:border-border aria-busy:bg-muted"
          >
            <span className="min-w-0 flex-1">
              {t(
                saving
                  ? "paper.flowFiles.saving"
                  : removed
                    ? "paper.proposalWorkspace.fileRemoved"
                    : conflict
                      ? "paper.proposalWorkspace.fileConflict"
                      : "paper.proposalWorkspace.fileSaveFailed",
              )}
            </span>
            {(conflict || removed) && dirty && draft && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void copy(draft.content).then((ok) => {
                    if (ok)
                      toast.success(t("paper.proposalWorkspace.draftCopied"))
                  })
                }}
              >
                {t("paper.proposalWorkspace.copyDraft")}
              </Button>
            )}
            {!removed && conflict && (
              <Button size="sm" variant="outline" onClick={reload}>
                {t("autoResearch.arl.files.edit.reloadLatest")}
              </Button>
            )}
          </div>
        )}
        <PaperRegionProvider
          workspaceId={workspaceId}
          onRequestAgent={onRequestAgent}
          onOpenFile={(next) => {
            if (
              next !== path &&
              !inFlight.current &&
              !aiInFlight.current &&
              discard()
            )
              onOpenFile(next)
          }}
        >
          <Tabs
            value={view}
            onValueChange={(next) => {
              if (busy) return
              setView(next as "preview" | "source")
              setSelectionState(null)
              if (next === "source") closeAI()
            }}
            className="flex min-h-0 flex-1 flex-col gap-3"
          >
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <TabsList aria-label={t("paper.chapterEditing.viewModes")}>
                <TabsTrigger value="preview" disabled={busy}>
                  <FileText data-icon="inline-start" />
                  {t("paper.editor.preview")}
                </TabsTrigger>
                {isText && !local && (
                  <TabsTrigger
                    value="source"
                    disabled={
                      busy || !source.data || (changed && !dirty) || removed
                    }
                  >
                    <FilePenLine data-icon="inline-start" />
                    {t("paper.chapterEditing.manualEdit")}
                  </TabsTrigger>
                )}
              </TabsList>
              {kind === "markdown" && (
                <Button
                  type="button"
                  size="sm"
                  variant={aiOpen ? "secondary" : "outline"}
                  aria-expanded={aiOpen}
                  disabled={busy}
                  onClick={() => (aiOpen ? closeAI() : openAI())}
                >
                  <Sparkles data-icon="inline-start" />
                  {t("paper.annotations.action")}
                </Button>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {changed && !conflict && !removed && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={reload}
                  >
                    {t("autoResearch.arl.files.edit.reloadLatest")}
                  </Button>
                )}
                <ProposalFileDownload
                  workspaceId={workspaceId}
                  sourceVersionId={baseline.versionId}
                  path={path}
                  label={t("paper.proposalWorkspace.downloadFile")}
                />
              </div>
            </div>
            {samplePassages?.length && local && savedContent !== undefined ? (
              <div
                className="flex shrink-0 flex-wrap gap-2"
                data-sample-passages=""
              >
                {samplePassages.map(({ quote, instruction }, index) => {
                  const start = savedContent.indexOf(quote)
                  const included = annotations.draft.items.some(
                    (item) =>
                      item.baseRevision ===
                        annotations.regions.find(
                          (region) => region.id === item.regionId,
                        )?.revision &&
                      item.path === path &&
                      item.selection?.original_text === quote &&
                      item.selection.start === start,
                  )
                  return (
                    <Button
                      key={quote}
                      size="sm"
                      variant="outline"
                      data-sample-passage={index}
                      data-demo-reading-end={!aiOpen || undefined}
                      type="button"
                      title={instruction}
                      disabled={
                        busy ||
                        changed ||
                        removed ||
                        included ||
                        !quote ||
                        start < 0 ||
                        start !== savedContent.lastIndexOf(quote)
                      }
                      onClick={() =>
                        openAI(
                          {
                            selection: {
                              start,
                              end: start + quote.length,
                              original_text: quote,
                            },
                            displayText: quote,
                          },
                          instruction,
                        )
                      }
                    >
                      {i18n.language.startsWith("zh")
                        ? "示例批注"
                        : "Sample note"}{" "}
                      {index + 1}
                      {included ? " ✓" : ""}
                    </Button>
                  )
                })}
              </div>
            ) : null}
            <div className="proposal-annotation-layout">
              <div
                ref={readingTrack}
                data-proposal-reading-track=""
                className="proposal-reading-track min-h-0 min-w-0 overflow-hidden rounded-md border border-border/60 bg-muted/10"
                style={{ width: readingLayout?.track ?? "100%" }}
                inert={aiOpen && !readingLayout?.side}
              >
                <TabsContent
                  value="preview"
                  className="relative m-0 h-full min-h-0 overflow-hidden"
                >
                  <div
                    ref={reading}
                    data-testid="proposal-chapter-reading"
                    className="h-full [&>section]:h-full"
                  >
                    <ReferencePreview
                      key={baseline.versionId}
                      workspaceId={workspaceId}
                      sourceVersionId={baseline.versionId}
                      sourceHash={baseline.hash}
                      path={path}
                      content={draft?.content ?? source.data?.content ?? ""}
                      loading={source.isLoading}
                      failed={source.isError}
                      hideHeader
                      selectable={kind === "markdown" && !dirty && !changed}
                    />
                  </div>
                  {retarget?.path === path &&
                    !changed &&
                    !source.isFetching &&
                    source.data && (
                      <div
                        data-annotation-retarget-id={retarget.id}
                        className="absolute right-3 bottom-3 left-3 flex items-start gap-2 rounded-md border bg-background p-3 text-sm shadow-sm"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="font-medium">
                            {t("paper.annotations.reselectPassage")}
                          </p>
                          <p className="line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground">
                            {annotations.draft.items.find(
                              (item) => item.id === retarget.id,
                            )?.instruction ?? retarget.instruction}
                          </p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            pendingRetargets.delete(workspaceId)
                            setRetarget(null)
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                      </div>
                    )}
                  {selected && !dirty && !changed && (
                    <Button
                      data-testid="proposal-chapter-selection-action"
                      data-sample-selection={samplePassages?.findIndex(
                        (passage) =>
                          passage.quote === selected.selection.original_text,
                      )}
                      type="button"
                      size="sm"
                      className="absolute top-3 right-3 shadow-sm"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        const result =
                          reading.current && savedContent !== undefined
                            ? readProposalTextSelection(
                                reading.current,
                                savedContent,
                                window.getSelection(),
                              )
                            : null
                        if (result) openAI(result)
                        else
                          setSelectionState({
                            key: readingKey,
                            selected: null,
                            unsupported: true,
                          })
                      }}
                    >
                      <Sparkles data-icon="inline-start" />
                      {t(
                        retarget?.path === path
                          ? "paper.annotations.confirmReselection"
                          : "paper.annotations.addSelection",
                      )}
                    </Button>
                  )}
                  {unsupported && (
                    <p
                      role="status"
                      className="absolute right-3 bottom-3 left-3 rounded-md border bg-background p-3 text-sm shadow-sm"
                    >
                      {t("paper.chapterEditing.unsupportedSelection")}
                    </p>
                  )}
                </TabsContent>
                <TabsContent
                  value="source"
                  className="m-0 h-full min-h-0"
                  onKeyDownCapture={(event) => {
                    if (
                      (event.metaKey || event.ctrlKey) &&
                      event.key.toLowerCase() === "s"
                    ) {
                      event.preventDefault()
                      void save()
                    }
                  }}
                >
                  {source.data && (
                    <ArtifactCodeEditor
                      filePath={path}
                      value={draft?.content ?? source.data.content}
                      readOnly={busy}
                      onChange={(content) => {
                        const next = {
                          initial:
                            manualDraft.current?.initial ?? source.data.content,
                          content,
                        }
                        manualDraft.current = next
                        setDraft(next)
                      }}
                      className="h-full min-h-0"
                    />
                  )}
                </TabsContent>
              </div>
              {aiOpen && (
                <div
                  className={cn(
                    "proposal-annotation-companion",
                    !readingLayout?.side && "proposal-annotation-overlay",
                  )}
                  style={{
                    width: readingLayout?.side
                      ? readingLayout.panel
                      : undefined,
                  }}
                >
                  <ProposalChapterAIPanel
                    key={`${workspaceId}:${path}`}
                    workspaceId={workspaceId}
                    path={path}
                    content={source.data?.content}
                    blocked={
                      removed
                        ? "removed"
                        : dirty
                          ? "manual"
                          : changed
                            ? "changed"
                            : null
                    }
                    target={aiTarget}
                    annotations={annotations}
                    onRequestAgent={onRequestAgent}
                    onPendingChange={(pending) => {
                      aiInFlight.current = pending
                      setAIPending(pending)
                    }}
                    onClose={closeAI}
                    onReload={reload}
                    onViewConversation={() => {
                      conversationFocus.current = true
                      leave()
                    }}
                    onApplied={approved}
                    onLocate={locate}
                    onRequestRetarget={requestRetarget}
                  />
                </div>
              )}
            </div>
          </Tabs>
        </PaperRegionProvider>
        {chapterReview &&
          view === "preview" &&
          kind === "markdown" &&
          !aiOpen &&
          !busy &&
          !dirty &&
          !changed &&
          !conflict &&
          !removed &&
          source.data &&
          !source.isError && (
            <ProposalReaderReview
              key={readingKey}
              {...chapterReview}
              path={path}
              onOpenFile={onOpenFile}
            />
          )}
        {isText && (view === "source" || dirty) && (
          <DialogFooter className="shrink-0">
            <Button
              size="sm"
              variant="outline"
              disabled={!dirty || busy}
              onClick={() => {
                if (discard()) {
                  setDraft(null)
                  setError(null)
                }
              }}
            >
              {t("autoResearch.arl.files.edit.revert")}
            </Button>
            <Button
              size="sm"
              disabled={
                !dirty || busy || conflict || removed || !draft?.content
              }
              onClick={() => void save()}
            >
              {saving && (
                <Loader2 data-icon="inline-start" className="animate-spin" />
              )}
              {t("common.save")}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
