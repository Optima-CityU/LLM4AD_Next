import { lazy, Suspense, useEffect, useRef, useState } from "react"
import type { PaperSourceVersionResponse, PaperWorkspaceDetail } from "@/client"
import type { ChapterReviewProps } from "@/components/Paper/ProposalChapterReview"
import type { ProposalPreviewPdf } from "@/components/Paper/ProposalDocumentPreview"
import ProposalFinalizationSteps, {
  type ProposalFinalizationContext,
} from "@/components/Paper/ProposalFinalizationSteps"
import type { PdfReviewProps } from "@/components/Paper/ProposalPdfReview"
import ProposalReviewDialog, {
  type ReviewTab,
  type ReviewView,
} from "@/components/Paper/ProposalReviewDialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  proposalRenderBuildMatches,
  proposalRenderExportAllowed,
  proposalRenderRevisionsEqual,
} from "@/lib/proposalRender"
import { chapterId, type Exercise, invalidate } from "./proposalExercise"
import { exerciseText } from "./proposalExerciseText"
import { proposalFinalization } from "./proposalFinalization"
import type { DemoSession } from "./useDemoSession"
import "@/components/Paper/RebuttalCitationReader.css"

const Pdf = lazy(() => import("@/components/Paper/RebuttalCitationPdf"))

/** Only a successfully painted proof can report its identity to the review dialog. */
function LocalPdf({
  zh,
  path,
  proof,
  onReady,
}: {
  zh: boolean
  path: string
  proof?: ProposalPreviewPdf
  onReady?: (pdf: ProposalPreviewPdf | null) => void
}) {
  const [bytes, setBytes] = useState<ArrayBuffer | null>()
  const host = useRef<HTMLDivElement>(null)
  const buildId = proof?.buildId
  const sourceVersionId = proof?.sourceVersionId
  const current = proof?.current
  useEffect(() => {
    const request = new AbortController()
    // Only the versioned static path provided by proposalPdf is permitted.
    if (
      !/^\/demo\/proposal\/(en|zh)-(distance|time)-(reading|formal)-[0-9a-f]+\.pdf$/.test(
        path,
      )
    ) {
      setBytes(null)
      return
    }
    void fetch(path, {
      credentials: "omit",
      redirect: "error",
      signal: request.signal,
    })
      .then((response) => (response.ok ? response.arrayBuffer() : null))
      .then((data) => {
        if (!request.signal.aborted) setBytes(data)
      })
      .catch(() => {
        if (!request.signal.aborted) setBytes(null)
      })
    return () => request.abort()
  }, [path])
  useEffect(() => {
    const root = host.current
    if (!root || !onReady || !buildId || !sourceVersionId) return
    let shown = false
    const check = () => {
      const painted =
        Boolean(root.querySelector('canvas[data-rendered="true"]')) &&
        !root.querySelector('[role="alert"]')
      if (shown === painted) return
      shown = painted
      onReady(
        painted
          ? { url: path, buildId, sourceVersionId, current: Boolean(current) }
          : null,
      )
    }
    const observer = new MutationObserver(check)
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributeFilter: ["data-rendered"],
    })
    check()
    return () => {
      observer.disconnect()
      onReady(null)
    }
  }, [onReady, buildId, sourceVersionId, current, path])
  const loading = (
    <p className="p-4" role="status">
      {zh ? "打开示例 PDF…" : "Opening the sample PDF…"}
    </p>
  )
  return (
    <div className="cr-document flex-1" ref={host}>
      {bytes === null ? (
        <p className="p-4" role="alert">
          {zh
            ? "样稿未能打开。请关闭后重试。"
            : "The sample could not be opened. Close the preview and try again."}
        </p>
      ) : bytes ? (
        <Suspense fallback={loading}>
          <Pdf bytes={bytes} matches={[]} stale={false} onNavigate={() => {}} />
        </Suspense>
      ) : (
        loading
      )}
    </div>
  )
}

type Props = {
  demo: DemoSession<Exercise>
  workspace: PaperWorkspaceDetail
  activeSource: PaperSourceVersionResponse
  chapterReview: ChapterReviewProps
  onOpenChapter: (path: string) => void
  onOpenHistory: () => void
  onRestoreFocus: () => void
}

function reviewGuide(
  copy: ReturnType<typeof exerciseText>,
  reviewed: boolean,
  selected: boolean,
  proof: Exercise["proof"],
  view?: ReviewView,
  sample?: boolean,
) {
  const { t, help } = copy
  const side = view || sample ? ("dialog" as const) : ("paper" as const)
  const step = (
    target: string,
    [title, body]: [string, string],
    done = false,
  ) => ({ side, target, title, body, done })
  const action = (id: string) => `[data-testid="proposal-finalization-${id}"]`
  if (sample) return step("", help.inspect)
  if (view) {
    if (view.tab === "templates") {
      const primary = '[data-testid="proposal-review-primary"]'
      if (view.saved && !view.edited)
        return step(primary, [
          t("版式已保存", "Layout saved"),
          t(
            "返回定稿页，核对当前版本并请求排版。",
            "Return to final review to check the current version and request its layout.",
          ),
        ])
      if (view.edited)
        return step(primary, [
          t("保存版式", "Save your layout"),
          t(
            "保存所选模板后，返回定稿核对。",
            "Save the selected template, then return to final review.",
          ),
        ])
      return step(".proposal-template-gallery", help["template-reading"])
    }
    if (view.previewReady && proof === "ready")
      return {
        ...step(action("confirm"), [
          t("确认当前样稿", "Approve this proof"),
          t(
            "用上方工具栏翻页或放大，核对两页内容后再确认。",
            "Use the toolbar to turn pages or zoom in. Check both pages before confirming.",
          ),
        ]),
        companions: ".cr-pager",
      }
    return step("", help.inspect)
  }
  if (!reviewed)
    return {
      ...step("review-all", help["review-all"]),
      companions: "[data-finalization-step=review]",
    }
  if (!selected)
    return step(action("choose-template"), help["template-reading"])
  if (proof === "ready") return step(action("open-pdf"), help.inspect)
  if (proof === "approved") return step(action("download"), help.download)
  if (proof === "downloaded")
    return step(
      "",
      [
        t(
          "演示完成，样稿仍可下载",
          "Tour complete. The approved proof is still available.",
        ),
        help.download[1],
      ],
      true,
    )
  return step(action("assistant"), help.layout)
}

export function useProposalDemoFinalization({
  demo,
  workspace,
  activeSource,
  chapterReview,
  onOpenChapter,
  onOpenHistory,
  onRestoreFocus,
}: Props) {
  const { state, zh, busy } = demo
  const copy = exerciseText(zh, state)
  const { t, turns } = copy
  const { snapshot, templates, revision, complete, reviewed } =
    proposalFinalization(zh, state, workspace, activeSource, chapterReview)
  const [view, setView] = useState<ReviewView>()
  const [sampleId, setSample] = useState<string>()
  const opener = useRef<Element | null>(null)
  const sampleOpener = useRef<Element | null>(null)
  const restore = (element: Element | null) => {
    if (
      element instanceof HTMLElement &&
      element !== document.body &&
      element.isConnected &&
      !element.matches(":disabled")
    )
      element.focus({ preventScroll: true })
    else onRestoreFocus()
  }
  useEffect(() => {
    if (!complete) {
      setView(undefined)
      setSample(undefined)
    }
  }, [complete])
  const sample = complete
    ? templates.items.find((item) => item.id === sampleId)
    : undefined
  const result = snapshot.result ?? null
  const approved =
    proposalRenderBuildMatches(result, revision) &&
    proposalRenderExportAllowed(result)
  const locked = busy || Boolean(chapterReview.reviewPending) || !complete
  const open = (next: ReviewTab) => {
    if (locked) return
    opener.current = document.activeElement
    setView({ tab: next, edited: false, saved: false, previewReady: false })
  }
  const openSample = (id: string) => {
    sampleOpener.current = document.activeElement
    setSample(id)
  }
  const close = () => setView(undefined)
  const openProof = () => {
    if (result?.pdf_url) open("layout")
  }
  const stale = state.proof === "stale"
  const request = (context: ProposalFinalizationContext) => {
    if (
      locked ||
      result ||
      !templates.selected ||
      !reviewed ||
      context.unreviewedPaths.length ||
      !proposalRenderRevisionsEqual(context, revision) ||
      context.templateId !== templates.selected.id
    )
      return
    demo.act({ proof: "ready" }, turns.layout)
  }
  const pdfReview: PdfReviewProps = {
    revision,
    assistantPending: busy,
    requestDisabledReason:
      stale && !reviewed
        ? t(
            "旧样稿已失效。请重新核对变动章节。",
            "The old proof is out of date. Review the changed chapters again.",
          )
        : !reviewed
          ? t("请先核对全部九章。", "Review all nine chapters first.")
          : !templates.selected
            ? t("请先选择并保存版式。", "Choose and save a layout first.")
            : undefined,
    reviewHint:
      approved && state.proof === "downloaded"
        ? t(
            "演示完成。你仍可下载当前样稿、回看章节或试用其他版式。",
            "Tour complete. You can still download this proof, revisit the chapters or try another layout.",
          )
        : approved
          ? t(
              "仅用于演示。修改正文、撤销核对或切换版式后需重新排版和确认。",
              "Demo only. Editing, withdrawing a check or changing layouts requires a new proof and approval.",
            )
          : stale
            ? t(
                "旧样稿已失效。请让助手重新排版。",
                "The old proof is out of date. Ask the assistant for a new one.",
              )
            : result
              ? t(
                  "核对当前两页示例 PDF，确认后才能下载。",
                  "Check the current two-page demo PDF before approving it for download.",
                )
              : undefined,
    pdf: {
      result,
      pending: false,
      canConfirm: !locked && state.proof === "ready",
      canExport: !locked && approved,
    },
    onDownloadPdf: () => {
      if (locked || !approved || !result?.pdf_url) return
      const link = document.createElement("a")
      link.href = result.pdf_url
      link.download = `demo-${result.pdf_url.split("/").pop()}`
      link.click()
      demo.change({ proof: "downloaded" })
    },
  }
  const panel = (dismiss: (afterClose?: () => void) => void) => (
    <>
      {!reviewed && (
        <Button
          size="sm"
          className="mx-3 my-2"
          variant="outline"
          disabled={locked}
          data-demo-target="review-all"
          onClick={() =>
            demo.act({ reviewed: chapterId.options, proof: invalidate(state) })
          }
        >
          {t(
            "演示快捷操作 · 核对剩余章节",
            "Demo shortcut · Mark remaining chapters reviewed",
          )}
        </Button>
      )}
      <ProposalFinalizationSteps
        {...chapterReview}
        {...pdfReview}
        workspaceId={workspace.id}
        sourceVersion={activeSource.version}
        template={templates.resolved ?? null}
        templateSelected={Boolean(templates.selected)}
        templateItem={templates.selected}
        reviewPending={locked}
        onOpenChapter={(path) => dismiss(() => onOpenChapter(path))}
        onChooseTemplate={() => dismiss(() => open("templates"))}
        onViewSample={(id) => dismiss(() => openSample(id))}
        onOpenHistory={() => dismiss(onOpenHistory)}
        onRequestAssistant={
          result ? undefined : (context) => dismiss(() => request(context))
        }
        onOpenPdf={() => dismiss(openProof)}
      />
    </>
  )
  const dialogs = (
    <>
      {view && complete && (
        <ProposalReviewDialog
          key={activeSource.id}
          {...chapterReview}
          reviewPending={locked}
          open
          initialTab={view.tab}
          onViewChange={setView}
          onOpenChange={(value) => {
            if (!value) close()
          }}
          workspaceId={workspace.id}
          projectTitle={workspace.title}
          layoutRevision={revision}
          unresolved={[]}
          templates={templates}
          fixedMetadataHint={t(
            "示例使用当前课题的标题与语言。",
            "This demo uses the current project title and language.",
          )}
          onApplyTemplate={async (id) => {
            if (locked || (id !== "reading" && id !== "formal"))
              throw new Error("Unavailable layout")
            if (id !== state.template)
              demo.act({ template: id, proof: invalidate(state) })
            return revision
          }}
          onPreviewSample={openSample}
          onRestoreFocus={() => restore(opener.current)}
          onOpenChapter={(path) => {
            close()
            onOpenChapter(path)
            return true
          }}
          onRequestFinalization={
            reviewed && templates.selected && !result ? request : undefined
          }
          pdfReview={{
            ...pdfReview,
            onConfirmPdf: (build) => {
              if (
                locked ||
                state.proof !== "ready" ||
                !proposalRenderBuildMatches(result, revision, build.buildId) ||
                build.sourceVersionId !== revision.sourceVersionId ||
                build.sourceHash !== revision.sourceHash
              )
                return
              close()
              demo.act({ proof: "approved" })
            },
          }}
          render={{
            result,
            pending: false,
            stale,
            failed: false,
            errorKind: null,
            phase: result ? "ready" : "idle",
            canExport: approved,
            preview: (onReady) =>
              result?.pdf_url && (
                <LocalPdf
                  key={result.build_id}
                  zh={zh}
                  path={result.pdf_url}
                  proof={{
                    url: result.pdf_url,
                    buildId: result.build_id ?? null,
                    sourceVersionId: result.source_version_id,
                    current: approved,
                  }}
                  onReady={onReady}
                />
              ),
          }}
        />
      )}
      {sample?.sample_pdf_url && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) setSample(undefined)
          }}
        >
          <DialogContent
            className="flex h-[90dvh] min-w-0 flex-col sm:max-w-5xl"
            data-testid="proposal-template-sample"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              requestAnimationFrame(() => restore(sampleOpener.current))
            }}
          >
            <DialogHeader className="pr-7 text-start">
              <DialogTitle>{sample.name}</DialogTitle>
              <DialogDescription>
                {t(
                  "仅预览当前正文的版式。需在定稿页单独请求排版并确认。",
                  "Layout sample for the current draft. Request and approve the proof separately in final review.",
                )}
              </DialogDescription>
            </DialogHeader>
            <LocalPdf
              key={sample.sample_pdf_url}
              zh={zh}
              path={sample.sample_pdf_url}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  )
  return {
    panel,
    dialogs,
    openProof,
    dialogOpen: Boolean(view || sample),
    guide: reviewGuide(
      copy,
      reviewed,
      Boolean(templates.selected),
      state.proof,
      view,
      Boolean(sample),
    ),
  }
}
