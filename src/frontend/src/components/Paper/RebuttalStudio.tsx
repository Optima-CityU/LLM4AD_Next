import {
  Activity,
  ArrowRight,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Mail,
  Network,
  PanelBottomClose,
  PanelBottomOpen,
  Sparkles,
  Undo2,
  UserRound,
  X,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels"
import { ApiError, type PaperMetadata, type PaperRegion } from "@/client"
import { usePaperServices } from "@/hooks/paperServices"
import { buildCitationIndex } from "@/lib/rebuttalCitations"
import {
  activeMetadata,
  type FlowText,
  mainPaperPath,
  projectRebuttalFlow,
  type StudioModel,
} from "@/lib/rebuttalFlow"
import type { RebuttalTree } from "@/lib/rebuttalTree"
import { reviewWriting } from "@/lib/reviewWriting"
import { usePaperRegionWorkbench } from "./PaperRegionWorkbench"
import { ProposalPaneFontControls } from "./ProposalPaneReadability"
import {
  PendingQuestion,
  type RebuttalReading,
  ReplyAnnotationButton,
  ReplyText,
  ReportText,
} from "./RebuttalBranches"
import { CitationCards, CitedReply } from "./RebuttalCitationCards"
import {
  CitationProvider,
  PaperPreviewButton,
  useRebuttalCitations,
} from "./RebuttalCitationContext"
import { RebuttalAddReport, RebuttalCopy } from "./RebuttalEditing"
import RebuttalFlowCanvas from "./RebuttalFlowCanvas"
import { RebuttalGuide } from "./RebuttalGuide"
import RebuttalMaterials from "./RebuttalMaterials"
import { MetadataEditor, PaperIdentity } from "./RebuttalPaperDetails"
import { RebuttalRegeneration } from "./RebuttalRegeneration"
import { useRebuttalStance } from "./RebuttalStance"
import { DocumentText, RebuttalPaper, RebuttalSummary } from "./RebuttalSummary"
import type { RebuttalWorkbenchProps } from "./RebuttalWorkbench"
import "./RebuttalStudio.css"

const key = "paper.flowStudio."
const empty: string[] = []
type StudioProps = {
  tree: RebuttalTree
  regions: PaperRegion[]
  reading: RebuttalReading
  actions: RebuttalWorkbenchProps
  storage: string
  children: ReactNode
}

export function ReplyCheck({
  region,
  workspaceId,
  dialog = false,
}: {
  region: PaperRegion
  workspaceId: string
  dialog?: boolean
}) {
  const { t } = useTranslation()
  const current = usePaperRegionWorkbench()
  const { regions } = usePaperServices()
  const [saving, setSaving] = useState(false)
  const [issue, error] = useState("")
  const lock = useRef(false)
  const snapshot = current?.query.data
  const done = snapshot?.checked_region_ids?.includes(region.id) === true
  if (
    !snapshot?.regions.some(
      (r) => r.id === region.id && r.revision === region.revision,
    )
  )
    return null
  const toggle = async () => {
    if (lock.current) return
    lock.current = true
    setSaving(true)
    error("")
    try {
      await regions.setReplyCheck({
        workspaceId,
        requestBody: {
          region_id: region.id,
          base_revision: region.revision,
          checked: !done,
        },
      })
      await current?.actions.refresh()
    } catch (e) {
      error(e instanceof ApiError && e.status === 409 ? "conflict" : "failed")
      void current?.actions.refresh()
    } finally {
      lock.current = false
      setSaving(false)
    }
  }
  return (
    <div className="rf-checks">
      {issue && (
        <p className="rb-caution" role="alert">
          {t(key + issue)}
        </p>
      )}
      <button
        type="button"
        disabled={saving}
        title={t(`${key}noEvidence`)}
        className={done ? "rb-action rb-outline" : "rb-action rf-confirm"}
        data-testid={
          dialog
            ? "reply-dialog-check"
            : done
              ? "rebuttal-undo-check"
              : "rebuttal-check"
        }
        onClick={toggle}
      >
        {done ? <Undo2 /> : <Check />}
        {t(key + (saving ? "saving" : done ? "undo" : "check"))}
      </button>
    </div>
  )
}

function Inspector({
  actions,
  tree,
  reading,
  regions,
  model,
  neighbors,
  move,
  id,
  open,
  close,
  metadata,
  mainPath,
}: Pick<StudioProps, "tree" | "actions" | "reading" | "regions"> & {
  model: StudioModel
  neighbors: string[]
  move: (id: string) => void
  id: string
  open: (id: string) => void
  close: () => void
  metadata?: PaperMetadata
  mainPath?: string
}) {
  const { t } = useTranslation()
  const item = model.map.get(id)
  const report = model.reports.get(id)
  const index = neighbors.indexOf(id)
  const section = useRef<HTMLElement>(null)
  const go = (key: string) => open(key.replace(/^question:/, "pending:"))
  const navigate: RebuttalReading = {
    ...reading,
    jump: go,
    step: report ? "reports" : "replies",
  }
  const title =
    report?.label ??
    (item ? `${item.code} · ${item.title}` : t("paper.flowGraph.paper"))
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        document.querySelector(
          "[role=dialog][data-state=open], [role=alertdialog], [role=menu]",
        )
      )
        return
      if (section.current?.querySelector("textarea:focus,input:focus")) return
      close()
    }
    document.addEventListener("keydown", handle)
    return () => document.removeEventListener("keydown", handle)
  }, [close])
  return (
    <aside
      className="rf-inspector"
      ref={section}
      aria-label={t(`${key}details`)}
    >
      <header>
        {item?.report && (
          <button
            type="button"
            className="rf-parent"
            title={item.report.label}
            onClick={() => open(`report:${item.report?.id}`)}
          >
            <UserRound />
            <span>{item.report.label}</span>
            <ChevronRight />
          </button>
        )}
        <strong title={title}>{title}</strong>
        {item?.reply && (
          <ReplyAnnotationButton
            reply={item.reply}
            onAnnotate={actions.onAnnotate}
          />
        )}
        {item?.reply?.region && item.reply.response.trim() && (
          <ReplyCheck
            region={item.reply.region}
            workspaceId={actions.workspace.id}
          />
        )}
        {index >= 0 && neighbors.length > 1 && (
          <>
            <button
              type="button"
              className="rf-icon"
              data-rebuttal-move="previous"
              disabled={!index}
              aria-label={t(`${key}previous`)}
              onClick={() => move(neighbors[index - 1])}
            >
              <ChevronLeft />
            </button>
            <button
              type="button"
              className="rf-icon"
              data-rebuttal-move="next"
              disabled={index >= neighbors.length - 1}
              aria-label={t(`${key}following`)}
              onClick={() => move(neighbors[index + 1])}
            >
              <ChevronRight />
            </button>
          </>
        )}
        <button
          type="button"
          className="rf-icon"
          aria-label={t(`${key}close`)}
          onClick={close}
        >
          <X />
        </button>
      </header>
      <div className="rf-doc" key={id}>
        {id === "paper" && (
          <>
            <PaperIdentity
              actions={actions}
              tree={tree}
              metadata={metadata}
              mainPath={mainPath}
            />
            {(tree.paperSummary ||
              tree.summary ||
              tree.constraints.length > 0) && (
              <RebuttalPaper tree={tree} actions={actions} regions={regions} />
            )}
            {!tree.reports.length && (
              <p className="rf-instruction">
                {t("paper.reviewWriting.nothing")}
              </p>
            )}
          </>
        )}
        {report && (
          <>
            {report.title && <h3>{report.title}</h3>}
            <ReportText report={report} actions={actions} reading={navigate} />
            {report.review &&
              !report.questions.length &&
              !report.replies.length && (
                <p className="rf-instruction">
                  {t("paper.reviewWriting.hint")}
                </p>
              )}
            {model.items
              .filter((p) => p.report === report)
              .map((p) => (
                <button
                  type="button"
                  className="rf-related"
                  key={p.id}
                  onClick={() => open(p.id)}
                >
                  {p.code} · {p.title} <ChevronRight />
                </button>
              ))}
          </>
        )}
        {item && (
          <>
            {item.reply && (
              <>
                {item.status === "stale" && (
                  <div className="rb-caution">
                    {t("paper.rebuttalTree.versionChanged")}
                  </div>
                )}
                <ReplyText reply={item.reply} actions={actions} />
              </>
            )}
            {item.question && item.report && (
              <PendingQuestion
                question={item.question}
                report={item.report}
                actions={actions}
              />
            )}
          </>
        )}
      </div>
    </aside>
  )
}

export function RebuttalStudio({
  tree,
  reading,
  actions,
  storage,
  regions,
  children,
}: StudioProps) {
  const { t } = useTranslation()
  const tr: FlowText = (k, f) => t(key + k, f)
  const context = usePaperRegionWorkbench()
  const { workspace, history, annotationDock, progress } = actions

  const checks = context?.query.data?.checked_region_ids ?? empty
  const model = useMemo(
    () => projectRebuttalFlow(tree, checks, (k, f) => t(key + k, f)),
    [tree, checks, t],
  )
  const metadata = activeMetadata(workspace, context?.query.data)
  const mainPath = mainPaperPath(tree.source, metadata)

  const write: FlowText = (k, f) => t(`paper.reviewWriting.${k}`, f)
  const snapshot = context?.query.data
  const { local } = usePaperServices()
  const stance = useRebuttalStance(workspace.id, actions.stance)
  const citations = useMemo(
    () =>
      buildCitationIndex(tree, model, snapshot, t("paper.replyStance.chair")),
    [tree, model, snapshot, t],
  )
  const work = useMemo(
    () =>
      reviewWriting(tree, model, snapshot, (k) =>
        t(`paper.reviewWriting.${k}`),
      ),
    [tree, model, snapshot, t],
  )
  const [view, setView] = useState<
    "node" | "summary" | "progress" | "unlinked"
  >(tree.legacy ? "summary" : "node")
  const [chosen, choose] = useState(model.first)
  const [focus, setFocus] = useState<string>()
  const [locate, bumpLocate] = useState(0)
  const host = useRef<HTMLElement>(null)
  const plotId = useId()
  const detailsId = useId()
  const previewPanel = usePanelRef()
  const [visible, setVisible] = useState(true)
  const documentForReview = work.documents.get(chosen)
  const chairSelected = chosen === "chair" && !!work.chair
  const id = documentForReview || chairSelected ? chosen : model.resolve(chosen)
  const nodeView = view === "node"
  const activeFocus = model.groups.find(
    (g) => g.key === focus && g.ids.includes(id),
  )
  const neighbors =
    activeFocus?.ids ??
    (model.reports.has(id)
      ? [...model.reports.keys()]
      : model.items.map((point) => point.id))

  const { onNodeChange } = actions
  const open = useCallback(
    (target: string, group?: string) => {
      previewPanel.current?.expand()
      if (
        target === "summary" ||
        target === "progress" ||
        target === "unlinked"
      ) {
        setView(target)
        return
      }
      setView("node")
      setFocus(group)
      const next =
        work.documents.has(target) || target === "chair"
          ? target
          : model.resolve(target)
      choose(next)
      onNodeChange?.(next)
      bumpLocate((n) => n + 1)
    },
    [model, previewPanel, work.documents, onNodeChange],
  )
  const ask = (
    action: "assemble" | "chair" | "analyze",
    prompt: string,
    reviewId?: string,
  ) =>
    actions.onWrite
      ? actions.onWrite(action, prompt, reviewId)
      : actions.onAsk(prompt)
  const askForDocument = (reviewId: string) =>
    ask(
      "assemble",
      stance.prompt(write("assemblyPrompt", { id: reviewId }), false),
      reviewId,
    )
  const trigger = () => {
    switch (work.action) {
      case "analyze":
        ask(
          "analyze",
          stance.prompt(
            write("analysisPrompt", { ids: work.analyze.join(", ") }),
            true,
          ),
        )
        break
      case "assemble":
        if (work.assembly && askForDocument(work.assembly.report.id))
          open(work.assembly.id)
        break
      case "check":
        if (work.check) open(work.check.id)
        break
      case "chair":
        if (ask("chair", stance.prompt(write("chairPrompt"), true)))
          open("chair")
        break
      case "open-chair":
        open("chair")
        break
    }
  }
  const generating =
    work.action === "analyze" ||
    work.action === "assemble" ||
    work.action === "chair"
  const hasGenerated = Boolean(
    tree.submission ||
      tree.chairText ||
      tree.shared ||
      tree.unlinked.length ||
      tree.unlinkedQuestions.length ||
      model.items.length ||
      Object.keys(snapshot?.reviewer_responses ?? {}).length ||
      tree.reports.some(
        (report) =>
          report.analysis.length ||
          report.questions.length ||
          report.replies.length,
      ),
  )
  const primaryText =
    work.action === "assemble"
      ? write("assemble", { name: work.assembly?.label ?? "" })
      : work.action === "analyze" && model.replies.length
        ? write("resume")
        : work.action
          ? write(work.action)
          : ""
  const requested = actions.requestedNode
  const seenRequest = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!requested || seenRequest.current === requested.key) return
    seenRequest.current = requested.key
    open(requested.id)
    actions.onVisited?.()
  }, [requested, open, actions.onVisited])
  const close = () => {
    previewPanel.current?.collapse()
    requestAnimationFrame(() =>
      Array.from(
        host.current?.querySelectorAll<HTMLButtonElement>("[data-flow-node]") ??
          [],
      )
        .find((b) => b.dataset.flowNode === id)
        ?.focus({ preventScroll: true }),
    )
  }
  const paperTitle =
    metadata?.title || workspace.title || tree.source?.filename || tr("unknown")
  const props = { metadata, mainPath, actions, tree }

  const contextLabel = [
    metadata?.authors?.join(", "),
    metadata?.venue,
    metadata?.submission_id && `#${metadata.submission_id}`,
  ]
    .filter(Boolean)
    .join(" · ")
  return (
    <CitationProvider
      index={citations}
      source={tree.source}
      mainPath={mainPath}
      navigate={open}
    >
      <section
        ref={host}
        className="rb-workbench rf-studio"
        data-testid="rebuttal-workbench"
        aria-label={t("paper.rebuttalTree.title")}
      >
        <header className="rf-head">
          <button
            className="rf-identity"
            type="button"
            onClick={() => open("paper")}
            title={paperTitle}
          >
            <span>
              <strong data-testid="rebuttal-paper-title">{paperTitle}</strong>
              <small title={contextLabel || mainPath}>
                {metadata
                  ? contextLabel || tr(metadata.origin)
                  : [mainPath, tr("unknown")].filter(Boolean).join(" · ")}
              </small>
            </span>
            {metadata && contextLabel && (
              <em>
                {metadata.origin === "assistant" && <Sparkles />}
                {tr(metadata.origin)}
              </em>
            )}
          </button>
          <PaperPreviewButton />
          <MetadataEditor {...props} />
          {annotationDock}
          <div className="rf-tools">
            <ProposalPaneFontControls />
            {history && <span>{history}</span>}
          </div>
          <RebuttalMaterials
            workspace={workspace}
            mainPath={mainPath}
            onReport={(target) => open(`report:${target}`)}
            onOpenSource={actions.onOpenSource}
            onHistory={actions.onHistory}
          />
          <RebuttalAddReport
            workspace={workspace}
            template={actions.reviewTemplate}
            disabledReason={
              actions.reviewTemplate ? undefined : actions.readOnlyHint
            }
          />
        </header>
        <div className="rf-bar">
          <b className="rf-graph-title">
            <Network />
            {tr("title")}
          </b>
          <RebuttalGuide
            model={model}
            active={nodeView && visible && activeFocus ? id : undefined}
            onLocate={open}
          />
          {!!model.unlinked && (
            <button
              type="button"
              className="rb-action rb-caution"
              onClick={() => open("unlinked")}
            >
              {tr("gaps")}
            </button>
          )}
          {progress && (
            <button
              type="button"
              className="rf-activity"
              data-running={!!actions.activityTitle}
              data-rebuttal-action="progress"
              title={t("paper.rebuttalTree.progress")}
              aria-label={t("paper.rebuttalTree.progress")}
              aria-pressed={view === "progress"}
              onClick={() => open(view === "progress" ? id : "progress")}
            >
              <Activity />
              <span>{t("paper.rebuttalTree.progress")}</span>
            </button>
          )}
          <div className="rf-writing-actions">
            {work.action && (
              <>
                {generating && stance.control}
                <button
                  type="button"
                  data-testid="rebuttal-primary"
                  data-action={work.action}
                  className="rb-action rf-primary"
                  disabled={
                    (!!actions.assistantBusy && generating) ||
                    !!actions.reviewTemplate
                  }
                  onClick={trigger}
                  title={actions.reviewTemplate?.hint ?? primaryText}
                >
                  {work.action === "check" ? (
                    <ArrowRight />
                  ) : work.action === "chair" ||
                    work.action === "open-chair" ? (
                    <Mail />
                  ) : (
                    <Sparkles />
                  )}
                  <span>
                    {actions.assistantBusy && generating
                      ? write("writing")
                      : primaryText}
                  </span>
                </button>
              </>
            )}
            {hasGenerated && (
              <RebuttalRegeneration
                tree={tree}
                actions={actions}
                stance={stance}
              />
            )}
          </div>
          <button
            type="button"
            className="rf-icon"
            aria-label={tr("details")}
            aria-expanded={visible}
            aria-controls={detailsId}
            title={tr("details")}
            onClick={() =>
              visible
                ? previewPanel.current?.collapse()
                : previewPanel.current?.expand()
            }
          >
            {visible ? <PanelBottomClose /> : <PanelBottomOpen />}
          </button>
        </div>
        {context?.query.isError && (
          <div role="alert" className="rb-notice">
            {t("paper.regions.loadFailed")}
            <button
              type="button"
              className="rb-action"
              onClick={() => void context.query.refetch()}
            >
              {t("paper.regions.retry")}
            </button>
          </div>
        )}
        <Group className="rf-board" orientation="vertical">
          <Panel id={plotId} defaultSize={local ? "50%" : "43%"} minSize="24%">
            <div className="rf-plot">
              <RebuttalFlowCanvas
                scope={local ? null : storage}
                fitOverview={local}
                branches={work.branches}
                chair={work.chair}
                paperTitle={paperTitle}
                version={tree.source?.version ?? 1}
                active={id}
                locate={locate}
                onSelect={open}
              />
            </div>
          </Panel>
          <Separator className="rf-divider" aria-label={tr("resize")} />
          <Panel
            id={detailsId}
            panelRef={previewPanel}
            defaultSize={local ? "50%" : "57%"}
            minSize={local ? "13rem" : "32%"}
            collapsible
            onResize={({ inPixels }) => setVisible(inPixels > 0)}
          >
            {visible && (
              <section className="rf-reader">
                <nav className="rf-modes" aria-label={tr("details")}>
                  <button
                    type="button"
                    data-testid="rebuttal-graph"
                    aria-pressed={nodeView}
                    onClick={() => open(id)}
                  >
                    <Network />
                    {tr("node")}
                  </button>
                  <button
                    type="button"
                    data-rebuttal-action="submission"
                    aria-pressed={view === "summary"}
                    onClick={() => open("summary")}
                    title={tr("checkedOf", {
                      count: model.done,
                      total: model.items.length,
                    })}
                  >
                    <BookOpen />
                    {tr("compiled")}
                    {tree.needsAssembly && (
                      <span
                        className="rb-caution"
                        title={t("paper.rebuttalTree.assembly")}
                      >
                        ●
                      </span>
                    )}
                  </button>
                  <span className="rf-spacer" />
                  {work.documents.size > 0 && (
                    <small data-testid="assembly-count">
                      {write("ready", {
                        completed: work.completed,
                        total: work.documents.size,
                      })}
                    </small>
                  )}
                  {!!model.items.length && (
                    <small data-testid="rebuttal-coverage">
                      {tr("draftCount", {
                        count: model.replies.length,
                        total: model.items.length,
                      })}{" "}
                      ·{" "}
                      {tr("checkedOf", {
                        count: model.done,
                        total: model.items.length,
                      })}
                    </small>
                  )}
                </nav>
                {view === "unlinked" ? (
                  <div className="rf-document">{children}</div>
                ) : view === "progress" ? (
                  <div className="rf-document">
                    {typeof progress === "function"
                      ? progress((step) =>
                          open(
                            step === "summary"
                              ? "summary"
                              : step === "reports"
                                ? (model.branches[0]?.id ?? "paper")
                                : model.first,
                          ),
                        )
                      : progress}
                  </div>
                ) : view === "summary" ? (
                  <div className="rf-document">
                    <RebuttalSummary
                      tree={tree}
                      actions={actions}
                      regions={regions}
                      reading={{
                        ...reading,
                        step: "summary",
                        jump: (target) =>
                          open(target.replace(/^question:/, "pending:")),
                      }}
                    />
                  </div>
                ) : chairSelected ? (
                  <div className="rf-document" key="chair">
                    {work.chair?.stale && (
                      <p className="rb-caution">{write("stale")}</p>
                    )}
                    <DocumentText
                      id="chair"
                      actions={actions}
                      region={tree.chair}
                      content={tree.chairText}
                    />
                  </div>
                ) : documentForReview ? (
                  <div
                    className="rf-document"
                    key={id}
                    data-testid="reviewer-document"
                  >
                    <div className="rb-actions">
                      <strong className="rf-spacer">
                        {documentForReview.label}
                      </strong>
                      {documentForReview.saved && (
                        <RebuttalCopy content={documentForReview.saved.text} />
                      )}
                      {documentForReview.ready &&
                        !documentForReview.current &&
                        (work.action !== "assemble" ||
                          work.assembly?.id !== id) && (
                          <button
                            type="button"
                            className="rb-action rf-primary"
                            disabled={actions.assistantBusy}
                            onClick={() =>
                              askForDocument(documentForReview.report.id)
                            }
                          >
                            {write("assembleNode")}
                          </button>
                        )}
                    </div>
                    {documentForReview.saved && !documentForReview.current && (
                      <p className="rb-caution">{write("stale")}</p>
                    )}
                    {documentForReview.saved ? (
                      <ReviewerDocument
                        text={documentForReview.saved.text}
                        reviewId={documentForReview.report.id}
                      />
                    ) : (
                      <p className="rf-instruction">
                        {actions.assistantBusy
                          ? write("writing")
                          : write("assemble", {
                              name: documentForReview.label,
                            })}
                      </p>
                    )}
                  </div>
                ) : (
                  <Inspector
                    key={id}
                    {...props}
                    model={model}
                    regions={regions}
                    reading={reading}
                    id={id}
                    open={open}
                    close={close}
                    neighbors={neighbors}
                    move={(target) => open(target, activeFocus?.key)}
                  />
                )}
              </section>
            )}
          </Panel>
        </Group>
      </section>
    </CitationProvider>
  )
}

function ReviewerDocument({
  text,
  reviewId,
}: {
  text: string
  reviewId: string
}) {
  const ctx = useRebuttalCitations()
  const items = ctx?.index.byReview.get(reviewId) ?? []
  const open = ctx?.open ?? (() => {})
  return (
    <>
      <CitedReply content={text} citations={items} onOpen={open} />
      <CitationCards citations={items} onOpen={open} />
    </>
  )
}
