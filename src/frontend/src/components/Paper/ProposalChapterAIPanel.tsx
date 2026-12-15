import {
  AlertCircle,
  ArrowLeft,
  Loader2,
  LocateFixed,
  Pencil,
  Plus,
  Send,
  Trash2,
} from "lucide-react"
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import PaperRegionRequests from "@/components/Paper/PaperRegionRequests"
import { usePaperRegionWorkbench } from "@/components/Paper/PaperRegionWorkbench"
import ProposalAnnotationRequests from "@/components/Paper/ProposalAnnotationRequests"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Textarea } from "@/components/ui/textarea"
import { localAnnotationError, usePaperServices } from "@/hooks/paperServices"
import { PaperRegionError } from "@/hooks/usePaperRegions"
import {
  type AnnotationAgentRequest,
  annotationTargetState,
  overlappingAnnotations,
  type ProposalAnnotations,
} from "@/hooks/useProposalAnnotations"
import type { PaperRegionSelection } from "@/lib/paperRegions"
import type { AnnotationDraftItem } from "@/lib/proposalAnnotations"

export type ChapterSelection = {
  selection: PaperRegionSelection
  displayText: string
}
export type ChapterTargetRequest = {
  id: string
  selected?: ChapterSelection
  annotationId?: string
  instruction?: string
}

/** Collect workspace remarks separately from model execution and source approval. */
export default function ProposalChapterAIPanel({
  workspaceId,
  path,
  content,
  blocked,
  target,
  annotations,
  onRequestAgent,
  onPendingChange,
  onClose,
  onViewConversation,
  onReload,
  onApplied,
  onLocate,
  onRequestRetarget,
}: {
  workspaceId: string
  path: string
  content: string | undefined
  blocked: "manual" | "changed" | "removed" | null
  target: ChapterTargetRequest
  annotations: ProposalAnnotations
  onRequestAgent: (request: AnnotationAgentRequest) => void
  onPendingChange: (pending: boolean) => void
  onClose: () => void
  onViewConversation: () => void
  onReload: () => void
  onApplied: (resetTarget: boolean) => void
  onLocate: (item: AnnotationDraftItem) => boolean
  onRequestRetarget: (item: AnnotationDraftItem) => void
}) {
  const { t } = useTranslation()
  const context = usePaperRegionWorkbench()
  const { local } = usePaperServices()
  const inputId = useId()
  const handledTarget = useRef<string | null>(null)
  const submitting = useRef(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | Error | null>(null)
  const alert = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (error)
      alert.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [error])
  const { draft, regions, query } = annotations
  const region = regions.find(
    (item) => item.kind === "proposal_section" && item.title === path,
  )
  const matches = Boolean(region && region.content === content)
  const ready = Boolean(!blocked && matches && region)
  const selected = draft.items.filter((item) => item.checked)
  const conflicts = overlappingAnnotations(draft.items)
  const invalidTarget = selected.some(
    (item) => annotationTargetState(item, regions) !== "current",
  )
  const missingInstruction = selected.some((item) => !item.instruction.trim())
  const invalidParent = Boolean(
    draft.parentBatchId &&
      !annotations.batches.some(
        (batch) =>
          batch.id === draft.parentBatchId && batch.state === "candidate",
      ),
  )
  const cannotSubmit = Boolean(
    blocked ||
      query.isLoading ||
      query.isError ||
      !selected.length ||
      selected.length > 50 ||
      conflicts.size ||
      invalidTarget ||
      invalidParent ||
      missingInstruction,
  )
  const requests = (context?.query.data?.requests ?? []).filter(
    (request) => request.region_id === region?.id,
  )
  const groups = new Map<string, AnnotationDraftItem[]>()
  for (const item of draft.items)
    groups.set(item.path, [...(groups.get(item.path) ?? []), item])

  useEffect(() => {
    if (!ready || !region || handledTarget.current === target.id) return
    handledTarget.current = target.id
    if (target.selected) {
      const id = target.annotationId
        ? annotations.retargetItem(target.annotationId, region, target.selected)
        : annotations.add(region, target.selected)
      if (!id) return
      if (target.instruction && !draft.items.some((item) => item.id === id))
        annotations.changeItem(id, { instruction: target.instruction })
      setActiveId(id)
      setError(null)
    }
  }, [
    target,
    ready,
    region,
    annotations.add,
    annotations.retargetItem,
    annotations.changeItem,
    draft.items,
  ])
  useEffect(() => {
    if (!activeId) return
    const element = document.getElementById(`${inputId}-${activeId}`)
    element?.focus({ preventScroll: true })
    element?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [activeId, inputId])

  const submit = async () => {
    if (submitting.current || cannotSubmit) return
    submitting.current = true
    setPending(true)
    onPendingChange(true)
    setError(null)
    try {
      const batch = await annotations.submit()
      if (batch?.state === "queued")
        onRequestAgent({
          id: batch.id,
          prompt: batch.prompt,
          kind: "annotation_batch",
        })
    } catch (cause) {
      setError(
        localAnnotationError(local, cause) ??
          (cause instanceof PaperRegionError && cause.status === 409
            ? "paper.annotations.requestConflict"
            : "paper.annotations.requestFailed"),
      )
    } finally {
      submitting.current = false
      setPending(false)
      onPendingChange(false)
    }
  }

  return (
    <aside
      data-testid="proposal-chapter-ai-panel"
      data-annotation-workspace={workspaceId}
      aria-labelledby={`${inputId}-title`}
      className="proposal-annotations-panel flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-md border bg-background"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-3">
        <h3 id={`${inputId}-title`} className="text-sm font-medium">
          {t("paper.annotations.title")}
        </h3>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={onClose}
        >
          <ArrowLeft data-icon="inline-start" />
          {t("paper.chapterEditing.backToReading")}
        </Button>
      </header>
      <div className="proposal-annotations-scroll flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs leading-5 text-muted-foreground">
            {t("paper.annotations.workspaceHint")}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!ready}
            onClick={() => {
              if (!region) return
              setActiveId(annotations.add(region))
              setError(null)
            }}
          >
            <Plus data-icon="inline-start" />
            {t("paper.annotations.addWhole")}
          </Button>
        </div>
        {blocked && (
          <Alert>
            <AlertCircle />
            <AlertDescription>
              {t(
                blocked === "manual"
                  ? "paper.chapterEditing.manualBlocked"
                  : "paper.chapterEditing.versionChanged",
              )}
              {blocked === "changed" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onReload}
                >
                  {t("autoResearch.arl.files.edit.reloadLatest")}
                </Button>
              )}
            </AlertDescription>
          </Alert>
        )}
        {!blocked && (!matches || query.isError) && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
          >
            {query.isLoading && (
              <Loader2
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            )}
            {t(
              query.isError
                ? "paper.annotations.loadFailed"
                : query.isLoading
                  ? "paper.annotations.loading"
                  : "paper.chapterEditing.unavailable",
            )}
            {query.isError && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void query.refetch()}
              >
                {t("paper.regions.retry")}
              </Button>
            )}
          </div>
        )}
        <section
          data-testid="proposal-annotation-list"
          aria-label={t("paper.annotations.listLabel")}
          className="min-w-0 flex flex-col gap-4"
        >
          {!draft.items.length && (
            <p className="text-sm leading-6 text-muted-foreground">
              {t("paper.annotations.empty")}
            </p>
          )}
          {Array.from(groups, ([chapter, items]) => (
            <section key={chapter} className="min-w-0 flex flex-col gap-2">
              <h4 className="break-words text-sm font-medium" title={chapter}>
                {chapter.split("/").pop()}
              </h4>
              <ol className="flex min-w-0 list-none flex-col gap-2">
                {items.map((item) => {
                  const number = draft.items.indexOf(item) + 1
                  const state = annotationTargetState(item, regions)
                  const active = activeId === item.id
                  return (
                    <li
                      key={item.id}
                      value={number}
                      data-annotation-id={item.id}
                      data-annotation-checked={item.checked}
                      className="min-w-0 flex flex-col gap-2 rounded-md border p-3"
                    >
                      <div className="flex items-start gap-2">
                        <Checkbox
                          className="mt-1"
                          checked={item.checked}
                          aria-label={t("paper.annotations.include", {
                            number,
                          })}
                          onCheckedChange={(checked) =>
                            annotations.changeItem(item.id, {
                              checked: checked === true,
                            })
                          }
                        />
                        <span className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                          {number}.
                        </span>
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
                          aria-expanded={active}
                          onClick={() => setActiveId(active ? null : item.id)}
                        >
                          <span className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-6">
                            {item.selection
                              ? item.displayText
                              : t("paper.annotations.wholeScope")}
                          </span>
                        </button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label={t("paper.annotations.locate")}
                          onClick={() => {
                            if (!onLocate(item))
                              setError("paper.annotations.locateUnavailable")
                          }}
                        >
                          <LocateFixed />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label={t("paper.annotations.remove")}
                          onClick={() => {
                            annotations.removeItem(item.id)
                            if (active) setActiveId(null)
                          }}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                      {active ? (
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor={`${inputId}-${item.id}`}>
                            {t("paper.annotations.remarkLabel", { number })}
                          </Label>
                          <Textarea
                            id={`${inputId}-${item.id}`}
                            data-testid="proposal-annotation-instruction"
                            value={item.instruction}
                            maxLength={50_000}
                            placeholder={t(
                              "paper.annotations.remarkPlaceholder",
                            )}
                            className="min-h-24"
                            onChange={(event) => {
                              annotations.changeItem(item.id, {
                                instruction: event.target.value,
                              })
                              setError(null)
                            }}
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="flex w-full items-start gap-2 text-left text-sm leading-6 text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
                          aria-label={t("paper.annotations.edit")}
                          onClick={() => setActiveId(item.id)}
                        >
                          <Pencil
                            className="mt-1 size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="line-clamp-2 whitespace-pre-wrap break-words">
                            {item.instruction ||
                              t("paper.annotations.remarkPlaceholder")}
                          </span>
                        </button>
                      )}
                      {conflicts.has(item.id) && (
                        <p className="text-xs leading-5 text-destructive">
                          {t("paper.annotations.overlap")}
                        </p>
                      )}
                      {state !== "current" && !query.isLoading && (
                        <div className="flex flex-col gap-2 text-xs leading-5 text-muted-foreground">
                          <p>
                            {t(
                              state === "removed"
                                ? "paper.annotations.removed"
                                : state === "selection"
                                  ? "paper.annotations.selectionChanged"
                                  : "paper.annotations.stale",
                            )}
                          </p>
                          {state === "stale" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={Boolean(blocked)}
                              onClick={() => annotations.confirmItem(item.id)}
                            >
                              {t("paper.annotations.confirmCurrent")}
                            </Button>
                          )}
                          {state === "selection" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={
                                blocked === "manual" || blocked === "removed"
                              }
                              onClick={() => onRequestRetarget(item)}
                            >
                              {t("paper.annotations.reselectPassage")}
                            </Button>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
            </section>
          ))}
        </section>
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          {draft.parentBatchId && (
            <div className="flex flex-col gap-2 rounded-md bg-muted/40 p-3 text-sm">
              <p>{t("paper.annotations.followUpHint")}</p>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={annotations.cancelFollowUp}
              >
                {t("paper.annotations.cancelFollowUp")}
              </Button>
            </div>
          )}
          <Label htmlFor={`${inputId}-shared`}>
            {t(
              draft.parentBatchId
                ? "paper.annotations.followUpInstruction"
                : "paper.annotations.sharedInstruction",
            )}
          </Label>
          <InputGroup>
            <InputGroupTextarea
              id={`${inputId}-shared`}
              data-testid="proposal-annotation-shared-instruction"
              value={draft.instruction}
              maxLength={50_000}
              placeholder={t("paper.annotations.sharedPlaceholder")}
              className="min-h-24"
              onChange={(event) => {
                annotations.setInstruction(event.target.value)
                setError(null)
              }}
            />
            <InputGroupAddon
              align="block-end"
              className="flex-wrap justify-between gap-2"
            >
              <span className="text-xs text-muted-foreground">
                {t("paper.annotations.selectedCount", {
                  count: selected.length,
                })}
              </span>
              <InputGroupButton
                data-testid="proposal-annotation-submit"
                type="submit"
                variant="default"
                size="sm"
                disabled={pending || cannotSubmit}
              >
                {pending ? (
                  <Loader2
                    data-icon="inline-start"
                    className="animate-spin motion-reduce:animate-none"
                  />
                ) : (
                  <Send data-icon="inline-start" />
                )}
                {t(
                  pending
                    ? "paper.annotations.submitting"
                    : "paper.annotations.submit",
                )}
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
          {missingInstruction && selected.length > 0 && (
            <p className="text-xs leading-5 text-muted-foreground">
              {t("paper.annotations.needsInstruction")}
            </p>
          )}
          {selected.length > 50 && (
            <p className="text-xs text-destructive">
              {t("paper.annotations.tooMany")}
            </p>
          )}
          {invalidParent && (
            <p className="text-xs text-destructive">
              {t("paper.annotations.requestConflict")}
            </p>
          )}
          {error && (
            <p
              ref={alert}
              role="alert"
              data-demo-error={error instanceof Error || undefined}
              className="text-sm text-destructive"
            >
              {error instanceof Error ? error.message : t(error)}
            </p>
          )}
        </form>
        <ProposalAnnotationRequests
          annotations={annotations}
          disabled={Boolean(blocked)}
          onApplied={() => onApplied(false)}
          onViewConversation={onViewConversation}
          onFollowUp={(batch) => {
            annotations.followUp(batch)
            setActiveId(batch.items[0]?.id ?? null)
            document
              .getElementById(`${inputId}-shared`)
              ?.focus({ preventScroll: true })
          }}
        />
        {region && requests.length > 0 && (
          <>
            <Separator />
            <h4 className="text-sm font-medium">
              {t("paper.annotations.legacyTitle")}
            </h4>
            <PaperRegionRequests
              region={region}
              requests={requests}
              presentation="chapter"
              disabled={Boolean(blocked) || !matches}
              onApplied={() => onApplied(false)}
            />
          </>
        )}
      </div>
    </aside>
  )
}
