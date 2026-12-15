import {
  ArrowUpRight,
  Circle,
  FileCheck2,
  LayoutTemplate,
  ListChecks,
  Loader2,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { useProposalRender } from "@/hooks/useProposalRender"
import type { ProposalTemplateParameters } from "@/hooks/useProposalTemplates"
import type {
  ProposalChapter,
  ProposalRenderRevision,
} from "@/lib/proposalDocument"
import { proposalRenderBuildMatches } from "@/lib/proposalRender"
import {
  type ChapterReviewProps,
  ProposalChapterChecklist,
} from "./ProposalChapterReview"
import {
  ProposalLayoutPreview,
  type ProposalPreviewPdf,
} from "./ProposalDocumentPreview"
import type { ProposalFinalizationContext } from "./ProposalFinalizationSteps"
import { usesReadingLayout } from "./ProposalLayoutAdjustment"
import ProposalLayoutLanguage from "./ProposalLayoutLanguage"
import { type PdfReviewProps, ProposalPdfReview } from "./ProposalPdfReview"
import { ProposalPreviewPlan } from "./ProposalPreviewPlan"
import ProposalTemplateChooser, {
  type ProposalTemplateView,
} from "./ProposalTemplateChooser"
import {
  type ProposalLayoutDraft,
  type ProposalTemplateApplyOptions,
  proposalReviewErrorKey,
  proposalReviewParameters,
  proposalReviewUpgradeAvailable,
  sameProposalReviewSource,
} from "./proposalReviewState"
import "./ProposalReview.css"

const key = "paper.proposalGuidance.review"
const reviewKey = "paper.reviewTypesetting"
const finalizationKey = "paper.finalization"
export type ReviewTab = "checklist" | "templates" | "layout"
export type ReviewView = {
  tab: ReviewTab
  edited: boolean
  saved: boolean
  previewReady: boolean
}
type ReviewRender = ReturnType<typeof useProposalRender>
type StaticPreview = Pick<
  ReviewRender,
  "pending" | "failed" | "errorKind" | "phase" | "stale" | "canExport"
> & {
  result: ReviewRender["result"] | null
  preview: (onReady: (pdf: ProposalPreviewPdf | null) => void) => ReactNode
}
type Session = {
  workspaceId: string
  identity: string
  draft: ProposalLayoutDraft
  edited: boolean
}
type Operation = {
  id: string
  workspaceId: string
  stamp: string
  templateId: string
  previousSourceId?: string
  preview: boolean
  navigation: number
  completed: boolean
}

/** Retain provisional layout choices while source application remains explicit. */
export default function ProposalReviewDialog({
  open,
  onOpenChange,
  chapters,
  unresolved,
  render,
  onViewChange,
  fixedMetadataHint,
  onOpenChapter,
  onRestoreFocus,
  templates,
  projectTitle = "",
  startOnTemplates = false,
  initialTab = startOnTemplates ? "templates" : "checklist",
  reviewPending,
  onReviewChapter,
  pdfReview,
  onApplyTemplate,
  onPreviewSample,
  workspaceId: suppliedWorkspaceId,
  layoutRevision,
  reviewStatus,
  onRequestFinalization,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  chapters: readonly ProposalChapter[]
  unresolved: readonly string[]
  render: ReviewRender | StaticPreview
  onViewChange?: (view: ReviewView) => void
  fixedMetadataHint?: string
  onOpenChapter: (path: string) => boolean
  onRestoreFocus: () => void
  templates?: ProposalTemplateView
  projectTitle?: string
  startOnTemplates?: boolean
  initialTab?: ReviewTab
  reviewPending?: boolean
  onReviewChapter?: ChapterReviewProps["onReviewChapter"]
  pdfReview?: PdfReviewProps
  workspaceId?: string
  layoutRevision?: ProposalRenderRevision | null
  prepareLayout?: () => Promise<ProposalRenderRevision>
  reviewStatus?: Readonly<Record<string, boolean>>
  onRequestFinalization?: (
    context: ProposalFinalizationContext,
  ) => void | Promise<void>
  onApplyTemplate?: (
    id: string,
    parameters: ProposalTemplateParameters,
    preview: boolean,
    options?: ProposalTemplateApplyOptions,
  ) => Promise<void> | Promise<ProposalRenderRevision>
  onPreviewSample?: (id: string) => void
}) {
  const { t } = useTranslation()
  const formId = `proposal-review-${useId()}`
  const workspaceId =
    suppliedWorkspaceId ?? templates?.workspaceId ?? "proposal-review"
  const [tab, setTab] = useState<ReviewTab>(initialTab)
  const [session, setSession] = useState<Session | null>(null)
  const [operation, setOperation] = useState<Operation | null>(null)
  const operationRef = useRef<Operation | null>(null)
  const lastSubmission = useRef<Operation | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState(false)
  const [pdf, setPdf] = useState<ProposalPreviewPdf | null>(null)
  const openedChapter = useRef(false)
  const navigation = useRef(0)
  const wasOpen = useRef(open)
  const activeWorkspace = useRef(workspaceId)
  activeWorkspace.current = workspaceId
  const currentTemplates = useRef(templates)
  currentTemplates.current = templates
  const sourceRevision =
    layoutRevision ??
    (templates?.sourceIdentity
      ? {
          ...templates.sourceIdentity,
          entryPaths: chapters.map((chapter) => chapter.path),
        }
      : null)
  const sourceIdentity = JSON.stringify([
    sourceRevision?.sourceVersionId,
    sourceRevision?.sourceHash,
  ])
  const acknowledgedSource = useRef<{
    workspaceId: string
    origin: string
    revision: ProposalRenderRevision
    templateId: string
    layoutLanguage?: ProposalLayoutDraft["layoutLanguage"]
  } | null>(null)
  const acknowledgement = acknowledgedSource.current
  const acknowledgedIdentity = acknowledgement
    ? JSON.stringify([
        acknowledgement.revision.sourceVersionId,
        acknowledgement.revision.sourceHash,
      ])
    : ""
  const requestRevision =
    acknowledgement?.workspaceId === workspaceId &&
    (sourceIdentity === acknowledgement.origin ||
      sourceIdentity === acknowledgedIdentity)
      ? acknowledgement.revision
      : sourceRevision
  useEffect(() => {
    if (
      acknowledgement &&
      (acknowledgement.workspaceId !== workspaceId ||
        (sourceIdentity !== acknowledgement.origin &&
          sourceIdentity !== acknowledgedIdentity))
    )
      acknowledgedSource.current = null
  }, [workspaceId, sourceIdentity, acknowledgement, acknowledgedIdentity])
  const receivePdf = useCallback(
    (value: ProposalPreviewPdf | null) => setPdf(value),
    [],
  )
  const drafted = chapters.filter((chapter) => chapter.has_content).length
  const ownSession = session?.workspaceId === workspaceId ? session : null
  const resolved = templates?.resolved
  const identity = templates?.configIdentity
  const configurationReady = Boolean(
    templates &&
      !templates.loading &&
      !templates.failed &&
      identity &&
      resolved &&
      templates.sourceIdentity,
  )
  const submission = lastSubmission.current
  const appliedSource = templates?.apply.data?.source_version
  const ownAcknowledgement = Boolean(
    submission &&
      submission.workspaceId === workspaceId &&
      appliedSource &&
      appliedSource.id !== submission.previousSourceId &&
      resolved?.id === submission.templateId &&
      sameProposalReviewSource(templates?.sourceIdentity, {
        sourceVersionId: appliedSource.id,
        sourceHash: appliedSource.content_hash,
      }),
  )
  const terminalRecovered = Boolean(
    operation &&
      ownAcknowledgement &&
      !render.pending &&
      ((render.canExport &&
        render.result?.source_version_id === appliedSource?.id &&
        render.result?.source_hash === appliedSource?.content_hash) ||
        render.phase === "failed"),
  )
  const busy = Boolean(
    templates?.apply.isPending ||
      render.pending ||
      (operation && !operation.completed && !terminalRecovered),
  )
  const conflict = Boolean(
    ownSession?.edited &&
      configurationReady &&
      ownSession.identity !== identity &&
      !ownAcknowledgement,
  )
  const readyDraft =
    configurationReady && ownSession && !conflict ? ownSession.draft : null
  const selected = templates?.items.find(
    (item) => item.id === readyDraft?.templateId,
  )
  const supportsAuthors = Boolean(
    selected?.capabilities?.parameters?.includes("authors"),
  )
  const parameters = readyDraft
    ? proposalReviewParameters(readyDraft, supportsAuthors, projectTitle)
    : null
  const validDraft = Boolean(
    readyDraft &&
      selected &&
      (parameters?.title?.length ?? 0) <= 2000 &&
      (parameters?.authors?.length ?? 0) <= 100,
  )
  const upgrade = proposalReviewUpgradeAvailable(
    ownSession?.draft.templateId ?? "",
    resolved,
  )

  useEffect(() => {
    if (open && !wasOpen.current) {
      setTab(initialTab)
      openedChapter.current = false
      navigation.current++
    }
    wasOpen.current = open
  }, [open, initialTab])
  useEffect(() => {
    if (!configurationReady || !templates || !identity || !resolved) return
    setSession((current) => {
      if (current?.workspaceId === workspaceId && current.identity === identity)
        return current
      if (
        current?.workspaceId === workspaceId &&
        current.edited &&
        !ownAcknowledgement
      )
        return current
      if (
        current?.workspaceId === workspaceId &&
        ownAcknowledgement &&
        submission
      ) {
        return {
          ...current,
          identity,
          edited: current.draft.stamp !== submission.stamp,
        }
      }
      return {
        workspaceId,
        identity,
        edited: false,
        draft: {
          templateId: templates.selectedId,
          layoutLanguage: resolved.parameters?.layout_language ?? undefined,
          title: resolved.parameters?.title ?? projectTitle,
          authors: (resolved.parameters?.authors ?? []).join(", "),
          upgradeCompatibilityStyle: false,
          stamp: crypto.randomUUID(),
        },
      }
    })
  }, [
    configurationReady,
    templates,
    identity,
    resolved,
    workspaceId,
    projectTitle,
    ownAcknowledgement,
    submission,
  ])
  useEffect(() => {
    if (!operation || (!operation.completed && !terminalRecovered)) return
    if (operationRef.current?.id !== operation.id) return
    operationRef.current = null
    setOperation(null)
    setOutcome(true)
    if (operation.preview && navigation.current === operation.navigation)
      setTab("layout")
  }, [operation, terminalRecovered])

  const changeTab = (value: string) => {
    navigation.current++
    setTab(value as ReviewTab)
  }
  const readChapter = (path: string) => {
    navigation.current++
    openedChapter.current = onOpenChapter(path)
  }
  const changeDraft = (draft: ProposalLayoutDraft) => {
    setSession((current) =>
      current?.workspaceId === workspaceId
        ? { ...current, draft, edited: true }
        : current,
    )
    setError(null)
    setOutcome(false)
  }
  const acceptLatestSource = (discard: boolean) => {
    if (!configurationReady || !templates || !identity || !resolved || busy)
      return
    lastSubmission.current = null
    setError(null)
    setSession((current) => ({
      workspaceId,
      identity,
      edited: !discard,
      draft:
        !discard && current?.workspaceId === workspaceId
          ? { ...current.draft, stamp: crypto.randomUUID() }
          : {
              templateId: templates.selectedId,
              layoutLanguage: resolved.parameters?.layout_language ?? undefined,
              title: resolved.parameters?.title ?? projectTitle,
              authors: (resolved.parameters?.authors ?? []).join(", "),
              upgradeCompatibilityStyle: false,
              stamp: crypto.randomUUID(),
            },
    }))
  }
  const apply = async (
    id: string,
    values: ProposalTemplateParameters,
    preview: boolean,
    options?: ProposalTemplateApplyOptions,
  ) => {
    if (
      !onApplyTemplate ||
      !validDraft ||
      busy ||
      operationRef.current ||
      !ownSession
    )
      return
    const attempt: Operation = {
      id: crypto.randomUUID(),
      workspaceId,
      stamp: ownSession.draft.stamp,
      templateId: id,
      previousSourceId: templates?.apply.data?.source_version.id,
      preview: false,
      navigation: navigation.current,
      completed: false,
    }
    operationRef.current = attempt
    lastSubmission.current = attempt
    setOperation(attempt)
    setError(null)
    setOutcome(false)
    try {
      const confirmedUpgrade =
        preview &&
        id === "nsfc" &&
        options?.upgradeCompatibilityStyle &&
        proposalReviewUpgradeAvailable(id, currentTemplates.current?.resolved)
      const appliedRevision = await onApplyTemplate(
        id,
        values,
        false,
        confirmedUpgrade ? { upgradeCompatibilityStyle: true } : undefined,
      )
      if (
        activeWorkspace.current !== workspaceId ||
        operationRef.current?.id !== attempt.id
      )
        return
      const applied = appliedRevision || null
      if (
        applied?.sourceVersionId &&
        applied.sourceHash &&
        applied.entryPaths.length
      ) {
        acknowledgedSource.current = {
          workspaceId,
          origin: sourceIdentity,
          revision: {
            ...applied,
            entryPaths: [...applied.entryPaths],
          },
          templateId: id,
          layoutLanguage: values.layout_language,
        }
        // A successful save can precede the new source query, including
        // idempotent saves for which the source identity never changes.
        setSession((current) =>
          current?.workspaceId === workspaceId &&
          current.draft.stamp === attempt.stamp
            ? { ...current, edited: false }
            : current,
        )
      }
      setOperation((current) =>
        current?.id === attempt.id ? { ...current, completed: true } : current,
      )
    } catch (cause) {
      if (
        activeWorkspace.current === workspaceId &&
        operationRef.current?.id === attempt.id
      ) {
        operationRef.current = null
        setOperation(null)
        lastSubmission.current = null
        setError(
          (cause as { status?: number }).status === 409
            ? t(`${reviewKey}.sourceConflict`)
            : (cause as Error).message || t("paper.templates.applyError"),
        )
      }
      throw cause
    }
  }
  const needsTemplateReview = Boolean(
    templates &&
      !templates.legacy &&
      ((upgrade && resolved?.id === "nsfc") || ownSession?.edited),
  )
  const requestFinalization = async (layoutRequest?: string) => {
    if (
      !onRequestFinalization ||
      !requestRevision?.sourceVersionId ||
      !requestRevision.sourceHash ||
      !requestRevision.entryPaths.length ||
      busy
    )
      return
    const paths = [...requestRevision.entryPaths]
    const justApplied =
      acknowledgement?.workspaceId === workspaceId &&
      requestRevision === acknowledgement.revision
    const language = justApplied
      ? acknowledgement.layoutLanguage
      : resolved?.parameters?.layout_language
    const appliedTemplateId = justApplied
      ? acknowledgement.templateId
      : resolved?.config_path || resolved?.legacy
        ? resolved.id
        : undefined
    const context: ProposalFinalizationContext = {
      ...requestRevision,
      entryPaths: paths,
      ...(layoutRequest ? { layoutRequest } : {}),
      reviewedPaths: paths.filter((path) => reviewStatus?.[path] === true),
      unreviewedPaths: paths.filter((path) => reviewStatus?.[path] !== true),
      ...(appliedTemplateId ? { templateId: appliedTemplateId } : {}),
      ...(appliedTemplateId && language ? { layoutLanguage: language } : {}),
      ...(resolved?.version &&
      resolved.id === appliedTemplateId &&
      sameProposalReviewSource(templates?.sourceIdentity, requestRevision)
        ? { templateVersion: resolved.version }
        : {}),
    }
    onOpenChange(false)
    try {
      await onRequestFinalization(context)
    } catch {
      if (activeWorkspace.current === workspaceId)
        setError(t(`${finalizationKey}.actionFailed`))
    }
  }
  const lockedReason = templates?.loading
    ? `${reviewKey}.loadingConfiguration`
    : templates?.failed
      ? `${reviewKey}.configurationFailed`
      : templates && !templates.sourceIdentity
        ? `${reviewKey}.noSource`
        : conflict
          ? `${reviewKey}.sourceConflict`
          : tab === "templates" && !selected
            ? `${reviewKey}.chooseTemplate`
            : !drafted && tab !== "templates"
              ? `${reviewKey}.noContent`
              : null
  const renderError = render.failed
    ? t(proposalReviewErrorKey(render.errorKind))
    : null
  const status =
    templates?.apply.isPending || (operation && !ownAcknowledgement && busy)
      ? t(`${reviewKey}.applying`)
      : render.pending || busy
        ? t(`${reviewKey}.rendering`)
        : (renderError ??
          (outcome
            ? t(`${reviewKey}.applied`)
            : render.canExport
              ? t(`${reviewKey}.ready`)
              : null))
  const emptyPreview =
    !render.result && !render.pending && !render.failed && !render.errorKind
  const visibleProof =
    tab === "layout" &&
    pdfReview &&
    sameProposalReviewSource(pdfReview.revision, requestRevision) &&
    !needsTemplateReview &&
    !busy &&
    !render.stale &&
    !render.failed &&
    pdf?.buildId &&
    pdfReview.revision &&
    proposalRenderBuildMatches(
      render.result,
      pdfReview.revision,
      pdf.buildId,
    ) &&
    pdf.buildId === pdfReview.pdf.result?.build_id &&
    pdf.sourceVersionId === pdfReview.pdf.result.source_version_id
      ? pdfReview
      : null
  const footerError =
    conflict && error === t(`${reviewKey}.sourceConflict`) ? null : error
  const footerReason =
    conflict && lockedReason === `${reviewKey}.sourceConflict`
      ? null
      : lockedReason
  const edited = Boolean(ownSession?.edited)
  const previewReady = Boolean(visibleProof)
  useEffect(() => {
    if (open) onViewChange?.({ tab, edited, saved: outcome, previewReady })
  }, [open, onViewChange, tab, edited, outcome, previewReady])

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) navigation.current++
        onOpenChange(value)
      }}
    >
      <DialogContent
        data-testid="proposal-review-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (!openedChapter.current) requestAnimationFrame(onRestoreFocus)
        }}
        className="proposal-review-dialog flex h-[min(92dvh,62rem)] min-w-0 flex-col gap-3 p-4 sm:max-w-6xl sm:p-6"
      >
        <DialogHeader className="proposal-review-header shrink-0 pr-7 text-left">
          <DialogTitle>
            {t(pdfReview ? `${reviewKey}.dialogTitle` : `${key}.title`)}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t(`${key}.description`)}
          </DialogDescription>
          {resolved && (
            <p
              data-template-applied-id={resolved.id}
              className="truncate text-xs leading-5 text-muted-foreground sm:overflow-visible sm:whitespace-normal"
            >
              {t(
                resolved.config_path || resolved.legacy
                  ? `${reviewKey}.appliedTemplate`
                  : `${reviewKey}.defaultTemplate`,
              )}{" "}
              · {templates?.selected?.name ?? resolved.name} ·{" "}
              {resolved.version}
              {resolved.customized
                ? ` · ${t("paper.templates.customized")}`
                : ""}
              {resolved.legacy ? ` · ${t("paper.templates.legacyName")}` : ""}
            </p>
          )}
        </DialogHeader>
        {conflict && (
          <div
            data-testid="proposal-template-draft-conflict"
            className="flex shrink-0 flex-col gap-2 rounded-md border bg-muted/30 p-3 text-sm"
          >
            <p>{t(`${reviewKey}.sourceConflict`)}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => acceptLatestSource(false)}
              >
                {t(`${reviewKey}.useLatest`)}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => acceptLatestSource(true)}
              >
                {t(`${reviewKey}.useApplied`)}
              </Button>
            </div>
          </div>
        )}
        <Tabs
          value={tab}
          onValueChange={changeTab}
          className="flex min-h-0 flex-1 flex-col gap-3"
        >
          <TabsList
            aria-label={t(`${reviewKey}.navigation`)}
            className="grid h-auto w-full shrink-0 grid-cols-3"
          >
            <TabsTrigger
              value="checklist"
              className="min-h-9 whitespace-normal"
            >
              <ListChecks className="size-4 shrink-0" />
              {t(`${reviewKey}.reviewTab`)}
            </TabsTrigger>
            <TabsTrigger
              value="templates"
              disabled={!templates}
              className="min-h-9 whitespace-normal"
            >
              <LayoutTemplate className="size-4 shrink-0" />
              {t(`${reviewKey}.templatesTab`)}
            </TabsTrigger>
            <TabsTrigger value="layout" className="min-h-9 whitespace-normal">
              {t(`${reviewKey}.previewTab`)}
            </TabsTrigger>
          </TabsList>
          <TabsContent
            value="checklist"
            className="proposal-review-body m-0 min-h-0 overflow-auto"
          >
            <div className="flex min-w-0 flex-col gap-4">
              {templates && (!onReviewChapter || ownSession?.edited) && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-3 text-sm">
                  <p className="min-w-0 flex-1 text-muted-foreground">
                    {ownSession?.edited
                      ? t(`${reviewKey}.draftRetained`)
                      : t(`${reviewKey}.chooseHint`)}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => changeTab("templates")}
                  >
                    {t("paper.templates.choose")}
                  </Button>
                </div>
              )}
              {onReviewChapter && reviewStatus ? (
                <ProposalChapterChecklist
                  chapters={chapters}
                  reviewStatus={reviewStatus}
                  onOpenChapter={readChapter}
                  onReviewChapter={onReviewChapter}
                  reviewPending={reviewPending}
                />
              ) : (
                <section className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold">
                    {t(`${key}.chapters`, { drafted, total: chapters.length })}
                  </h3>
                  <ul className="divide-y divide-border/50 rounded-md border border-border/60">
                    {chapters.map((chapter) => (
                      <li
                        key={chapter.path}
                        className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2 text-xs"
                      >
                        {chapter.has_content ? (
                          <FileCheck2
                            className="size-4 text-primary"
                            aria-hidden="true"
                          />
                        ) : (
                          <Circle
                            className="size-3.5 text-muted-foreground"
                            aria-hidden="true"
                          />
                        )}
                        <span className="min-w-0 flex-1 wrap-anywhere font-medium">
                          {chapter.title}
                        </span>
                        <span className="text-muted-foreground">
                          {t(
                            `${key}.${chapter.has_content ? "drafted" : "notDrafted"}`,
                          )}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => readChapter(chapter.path)}
                        >
                          {t(`${key}.openChapter`)}
                          <ArrowUpRight />
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <section className="flex flex-col gap-2 border-t pt-3">
                <h3 className="text-sm font-semibold">{t(`${key}.verify`)}</h3>
                {unresolved.length > 0 && (
                  <ul className="list-disc pl-5 text-xs leading-relaxed">
                    {unresolved.map((question) => (
                      <li key={question} className="wrap-anywhere">
                        {question}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(`${key}.manualChecks`)}
                </p>
              </section>
            </div>
          </TabsContent>
          <TabsContent
            value="templates"
            className="proposal-review-body m-0 min-h-0 overflow-auto"
          >
            {templates && onApplyTemplate && onPreviewSample && ownSession ? (
              <>
                {!templates.legacy && !fixedMetadataHint && (
                  <ProposalLayoutLanguage
                    value={ownSession.draft.layoutLanguage ?? null}
                    disabled={
                      !readyDraft ||
                      busy ||
                      templates.loading ||
                      templates.failed
                    }
                    onChange={(layoutLanguage) =>
                      changeDraft({
                        ...ownSession.draft,
                        layoutLanguage,
                        stamp: crypto.randomUUID(),
                      })
                    }
                  />
                )}
                <ProposalTemplateChooser
                  controller={templates}
                  title={projectTitle}
                  fixedMetadataHint={fixedMetadataHint}
                  disabled={busy || conflict}
                  draft={ownSession.draft}
                  onDraftChange={changeDraft}
                  formId={formId}
                  hideActions
                  onApply={apply}
                  onSample={(id) => {
                    navigation.current++
                    onPreviewSample(id)
                  }}
                />
              </>
            ) : (
              <div
                role="status"
                className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
              >
                <p>
                  {t(
                    templates?.failed
                      ? `${reviewKey}.configurationFailed`
                      : templates?.loading
                        ? `${reviewKey}.loadingConfiguration`
                        : `${reviewKey}.noSource`,
                  )}
                </p>
                {templates?.failed && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={templates.retry}
                  >
                    {t("common.retry")}
                  </Button>
                )}
              </div>
            )}
          </TabsContent>
          <TabsContent
            value="layout"
            className="m-0 flex min-h-0 flex-col overflow-hidden"
          >
            {emptyPreview ? (
              <ProposalPreviewPlan
                chapters={chapters}
                reviewStatus={reviewStatus ?? {}}
                projectTitle={projectTitle}
                templates={templates}
                onChooseTemplate={() => changeTab("templates")}
                onOpenChapter={readChapter}
              />
            ) : "preview" in render ? (
              render.preview(receivePdf)
            ) : (
              <ProposalLayoutPreview
                render={{
                  ...render,
                  confirm: async () => {
                    await requestFinalization()
                    return null
                  },
                }}
                dirty={false}
                onPdfReady={receivePdf}
                showDownload={needsTemplateReview}
              />
            )}
          </TabsContent>
        </Tabs>
        <footer
          data-testid="proposal-review-footer"
          className="proposal-review-footer flex shrink-0 flex-col gap-2 border-t pt-3"
        >
          {footerError && (
            <p role="alert" className="text-sm text-destructive">
              {footerError}
            </p>
          )}
          {visibleProof ? (
            <ProposalPdfReview
              key={pdf?.buildId}
              {...visibleProof}
              onContinueEditing={() => changeTab("checklist")}
              onChangeTemplate={() => changeTab("templates")}
              readingLayout={usesReadingLayout(resolved)}
              onRequestAssistant={
                onRequestFinalization ? requestFinalization : undefined
              }
              reviewPending={reviewPending}
            />
          ) : (
            <>
              <div
                data-testid="proposal-review-status"
                role="status"
                aria-live="polite"
                className="flex min-w-0 items-center gap-2 text-xs leading-5 text-muted-foreground"
              >
                {busy && (
                  <Loader2
                    className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                <span>{status ?? (footerReason ? t(footerReason) : "")}</span>
              </div>
              <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
                {tab === "templates" &&
                  selected &&
                  !outcome &&
                  !fixedMetadataHint && (
                    <Button
                      className="proposal-template-focus"
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        document
                          .getElementById(formId)
                          ?.querySelector<HTMLInputElement>(
                            ".proposal-template-parameters input",
                          )
                          ?.focus()
                      }}
                    >
                      {t(`${reviewKey}.parameters`)}
                    </Button>
                  )}
                {tab === "templates" &&
                outcome &&
                !ownSession?.edited &&
                !busy ? (
                  <Button
                    data-testid="proposal-review-primary"
                    className="proposal-review-primary"
                    type="button"
                    size="sm"
                    onClick={() => onOpenChange(false)}
                  >
                    {t(`${reviewKey}.returnToReview`)}
                  </Button>
                ) : tab === "templates" ? (
                  <Button
                    data-testid="proposal-review-primary"
                    type="submit"
                    form={formId}
                    size="sm"
                    className="proposal-review-primary"
                    disabled={busy || !validDraft || templates?.legacy}
                  >
                    {t(
                      upgrade
                        ? `${finalizationKey}.upgradeTemplate`
                        : `${finalizationKey}.saveTemplate`,
                    )}
                  </Button>
                ) : needsTemplateReview ? (
                  <Button
                    data-testid="proposal-review-primary"
                    type="button"
                    size="sm"
                    className="proposal-review-primary"
                    onClick={() => changeTab("templates")}
                  >
                    {t("paper.templates.choose")}
                  </Button>
                ) : tab === "layout" && pdf?.current && render.canExport ? (
                  <Button
                    data-testid="proposal-review-primary"
                    size="sm"
                    className="proposal-review-primary"
                    asChild
                  >
                    <a href={pdf.url} download="research-proposal.pdf">
                      {t("paper.proposalDocument.downloadPdf")}
                    </a>
                  </Button>
                ) : (
                  <Button
                    data-testid="proposal-review-primary"
                    type="button"
                    size="sm"
                    className="proposal-review-primary"
                    disabled={
                      !drafted ||
                      busy ||
                      reviewPending ||
                      pdfReview?.assistantPending ||
                      (tab === "layout" &&
                        Boolean(render.result?.pdf_url) &&
                        !pdf &&
                        !render.failed) ||
                      !onRequestFinalization ||
                      !requestRevision ||
                      (Boolean(templates) && !configurationReady)
                    }
                    onClick={() => {
                      void requestFinalization()
                    }}
                  >
                    {t(`${finalizationKey}.sendToAssistant`)}
                  </Button>
                )}
              </div>
            </>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  )
}
