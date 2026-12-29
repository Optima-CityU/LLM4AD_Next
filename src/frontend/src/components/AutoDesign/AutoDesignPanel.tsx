import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import {
  AlertCircle,
  ArrowLeft,
  ChartNoAxesCombined,
  History,
  PanelRightOpen,
  Paperclip,
  Route,
  Sparkles,
} from "lucide-react"
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import {
  ApiError,
  type AutoDesignSessionResponse,
  Llm4AdAutodesignService,
  type TaskResponse,
} from "@/client"
import {
  RESEARCH_RAIL_DIVIDER_WIDTH,
  ResearchRightRail,
  researchRailDragSurface,
} from "@/components/AutoResearch/ResearchRightRail"
import AutoDesignBuildHistory from "@/components/Evolution/TaskDetail/AutoDesignBuildHistory"
import PaperNativeRuntime from "@/components/Paper/PaperNativeRuntime"
import {
  ProposalPaneFontControls,
  ProposalPaneReadability,
} from "@/components/Paper/ProposalPaneReadability"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { InputGroupButton } from "@/components/ui/input-group"
import {
  autoDesignTaskSessionOptions,
  useAutoDesignContext,
  useAutoDesignFile,
  useAutoDesignFiles,
} from "@/hooks/useAutoDesign"
import { useEvolution } from "@/hooks/useEvolution"
import { usePersistentState } from "@/hooks/usePersistentState"
import {
  AUTO_DESIGN_REFERENCE_ACCEPT,
  autoDesignKeys,
  autoDesignModelProfile,
  autoDesignTaskSearch,
  isAutoDesignExecutionLocked,
  isAutoDesignReferenceName,
} from "@/lib/autoDesign"
import {
  autoDesignFileRevision,
  autoDesignProjectFiles,
} from "@/lib/autoDesignPresentation"
import type {
  DesignBrief,
  DesignPublications,
  DesignStudioProps,
} from "@/lib/autoDesignStudio"
import { taskKeys } from "@/lib/task-queries"
import { cn } from "@/lib/utils"
import { AnalysisAttachments } from "./AnalysisAttachments"
import AutoDesignFileBrowser, {
  type DesignFileArea,
  useDesignFileDraft,
} from "./AutoDesignFileBrowser"
import AutoDesignMemoryDialog from "./AutoDesignMemoryDialog"
import AutoDesignSettings from "./AutoDesignSettings"
import AutoDesignStatusBadge from "./AutoDesignStatusBadge"
import { DesignBriefEditor, useDesignBranch } from "./DesignActions"
import DesignAnalysis from "./DesignAnalysis"
import DesignBuild from "./DesignBuild"
import { useDesignDiscussion } from "./DesignDiscussion"
import DesignFileNotes from "./DesignFileNotes"
import DesignFilesMenu from "./DesignFilesMenu"
import "./DesignWorkspace.css"

type Props = {
  sessionId?: string
  taskId?: string
  projectId?: string
  onOpenTask?: (task: TaskResponse) => void
  headerAction?: ReactNode
}

export default function AutoDesignPanel({
  sessionId,
  taskId,
  projectId,
  onOpenTask,
  headerAction,
}: Props) {
  const { t } = useTranslation()
  const taskSession = useQuery({
    ...autoDesignTaskSessionOptions(taskId ?? ""),
    enabled: Boolean(taskId && !sessionId),
  })
  const resolvedId = sessionId ?? taskSession.data?.id
  const session = useQuery({
    queryKey: autoDesignKeys.session(resolvedId ?? ""),
    queryFn: () =>
      Llm4AdAutodesignService.getSession({ sessionId: resolvedId! }),
    enabled: Boolean(resolvedId),
    refetchInterval: 5000,
  })
  const error = taskSession.error ?? session.error
  const detail =
    error instanceof ApiError && error.status >= 400 && error.status < 500
      ? (error.body as { detail?: unknown } | undefined)?.detail
      : undefined
  if (
    (!taskSession.data && taskSession.isError) ||
    (!session.data && session.isError)
  )
    return (
      <div className="space-y-3">
        {headerAction}
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>{t("autodesign.sessionFailed")}</AlertTitle>
          <AlertDescription className="space-y-2">
            {typeof detail === "string" && <p>{detail}</p>}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (resolvedId) void session.refetch()
                else void taskSession.refetch()
              }}
            >
              {t("common.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    )
  if (!session.data)
    return (
      <div className="space-y-3 p-3">
        {headerAction}
        <p role="status" className="text-sm text-muted-foreground">
          {t("common.loading")}
        </p>
      </div>
    )
  return (
    <SessionPanel
      key={session.data.id}
      session={session.data}
      taskId={taskId}
      projectId={projectId}
      onOpenTask={onOpenTask}
      headerAction={headerAction}
    />
  )
}

function SessionPanel({
  session,
  taskId,
  projectId,
  onOpenTask,
  headerAction,
}: Omit<Props, "sessionId"> & { session: AutoDesignSessionResponse }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const context = useAutoDesignContext(session.id, taskId)
  const bound = context.data?.task
  const isAnalysis = Boolean(bound && bound.status !== "uninitialized")
  const files = useAutoDesignFiles(
    session.id,
    "draft",
    undefined,
    context.isSuccess && !isAnalysis,
  )
  const references = useAutoDesignFiles(session.id, "references")
  const welcome = isAnalysis
    ? bound?.status === "failed"
      ? "failure"
      : "result"
    : bound || context.data?.studio?.design_brief || files.data?.files.length
      ? "resume"
      : "start"
  const guidance = useMemo(
    () => ({
      title: t(`autodesign.guided.${welcome}`),
      icon: isAnalysis ? (
        <ChartNoAxesCombined aria-hidden="true" />
      ) : (
        <Route aria-hidden="true" />
      ),
      placeholder: isAnalysis
        ? t("autodesign.guided.resultPlaceholder")
        : welcome === "start"
          ? t("autodesign.guided.goalPlaceholder")
          : undefined,
      starter:
        welcome === "start" ? (
          <span className="ad-example">
            <small>{t("autodesign.guided.startExampleLabel")}</small>
            <strong>{t("autodesign.guided.startExampleTitle")}</strong>
          </span>
        ) : undefined,
      description: t(`autodesign.guided.${welcome}Hint`),
      examples: [
        t(
          welcome === "start"
            ? "autodesign.guided.example"
            : `autodesign.guided.${welcome}Example`,
        ),
      ],
    }),
    [isAnalysis, welcome, t],
  )
  useEffect(
    () => () => {
      // Reopen the persisted conversation through a fresh authenticated bootstrap.
      void queryClient.invalidateQueries({
        queryKey: ["paper-runtime-session", session.id],
        refetchType: "none",
      })
    },
    [queryClient, session.id],
  )
  const [settings, setSettings] = useState<"model" | "preferences" | null>(null)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const uploadInput = useRef<HTMLInputElement>(null)
  const [inspecting, setInspecting] = useState(false)
  const inspectTrigger = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const [rightCollapsed, setRightCollapsed] = usePersistentState(
    "autodesign:rightCollapsed",
    false,
  )
  const evolution = useEvolution()
  const frame = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [pane, setPane] = usePersistentState("autodesign:designWidth", 0)
  const narrow = width < 806
  const historyTrigger = useRef<HTMLButtonElement>(null)
  const [history, showHistory] = useState(false)
  const [memory, showMemory] = useState(false)
  const [editing, setEditing] = useState(false)
  const [request, setRequest] = useState<{ id: string; prompt: string } | null>(
    null,
  )
  const outstanding = useRef<string | null>(null)
  const [brief, setBrief] = useState<{
    initial: DesignBrief
    revision: string
    taskId?: string
  }>()
  const child = useDesignBranch(() => showHistory(false))
  const fileDraft = useDesignFileDraft()
  const [annotationPath, setAnnotationPath] = useState("")
  const annotationSource = useAutoDesignFile(
    session.id,
    "draft",
    isAnalysis ? "" : annotationPath,
  )
  const unsavedPaths = Object.keys(fileDraft.buffers[0])
  const unsaved = unsavedPaths.length > 0
  const [paths, setPaths] = useState<
    Partial<Record<DesignFileArea, string | null>>
  >({})
  const [previewView, setPreviewView] = useState<DesignFileArea | null>(null)
  const [filesSaving, setFilesSaving] = useState(false)
  const previewTrigger = useRef<HTMLElement | null>(null)
  const fileMenuTrigger = useRef<HTMLButtonElement>(null)
  const openPreview = (area: DesignFileArea, path?: string) => {
    if (!previewView) {
      const origin = document.activeElement
      previewTrigger.current =
        origin instanceof HTMLElement && origin !== document.body
          ? origin
          : null
    }
    if (path) setPaths((previous) => ({ ...previous, [area]: path }))
    setPreviewView(area)
  }
  const inspector = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const panel = inspector.current
    if (!panel || !inspecting || !narrow) return
    const onEscape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        panel.contains(event.target as Node)
      )
        setInspecting(false)
    }
    document.addEventListener("keydown", onEscape)
    return () => document.removeEventListener("keydown", onEscape)
  }, [inspecting, narrow])
  const wasInspecting = useRef(false)
  const closeInspector = () => setInspecting(false)
  useLayoutEffect(() => {
    if (!narrow) setInspecting(false)
    else if (inspecting) backButton.current?.focus({ preventScroll: true })
    else if (wasInspecting.current)
      inspectTrigger.current?.focus({ preventScroll: true })
    wasInspecting.current = inspecting
  }, [narrow, inspecting])
  const upload = useMutation({
    mutationFn: (selectedFiles: File[]) =>
      Llm4AdAutodesignService.uploadMaterials({
        sessionId: session.id,
        formData: {
          files: selectedFiles,
          relative_paths: selectedFiles.map(
            (file) => file.webkitRelativePath || file.name,
          ),
        },
      }),
    onSuccess: (_result, selectedFiles) => {
      const first = selectedFiles[0]
      openPreview("references", first?.webkitRelativePath || first?.name)
      void queryClient.invalidateQueries({ queryKey: autoDesignKeys.all })
      toast.success(t("autodesign.materialsUploaded"))
    },
    onError: () => toast.error(t("autodesign.materialsFailed")),
  })
  const saving = filesSaving || upload.isPending
  useEffect(() => {
    if (!unsaved) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [unsaved])
  const familyRevision = JSON.stringify(
    (context.data?.family ?? []).map((member) => [
      member.id,
      member.name,
      member.status,
      member.active_child_id,
      member.input_args,
    ]),
  )
  const previousFamilyRevision = useRef<string | null>(null)
  useEffect(() => {
    if (!context.data || previousFamilyRevision.current === familyRevision)
      return
    previousFamilyRevision.current = familyRevision
    // Canonical task queries retain their full configuration and credentials.
    void queryClient.invalidateQueries({ queryKey: taskKeys.allTasks })
    for (const member of context.data.family ?? [])
      void queryClient.invalidateQueries({
        queryKey: taskKeys.detail(member.id),
      })
    if (context.data.root_task_id)
      void queryClient.invalidateQueries({
        queryKey: taskKeys.tree(context.data.root_task_id),
      })
  }, [context.data, familyRevision, queryClient])
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: autoDesignKeys.all })
  const report =
    context.data?.validation_report ?? session.validation_report ?? {}
  const current = Boolean(
    context.data?.validation_current && !context.data?.draft_conflicts?.length,
  )
  const projectFiles = autoDesignProjectFiles(
    files.data?.files ?? [],
    context.data?.selected_project_path,
  )
  const previousTitle = useRef(session.title)
  useEffect(() => {
    if (previousTitle.current === session.title) return
    previousTitle.current = session.title
    void queryClient.invalidateQueries({ queryKey: autoDesignKeys.sessions })
  }, [session.title, queryClient])
  const draftRevision =
    !isAnalysis && files.isSuccess
      ? autoDesignFileRevision(projectFiles)
      : undefined
  const referenceRevision = references.isSuccess
    ? autoDesignFileRevision(references.data.files)
    : undefined
  const [seenRevisions, setSeenRevisions] = useState<
    Partial<Record<"draft" | "references", string>>
  >({})
  useEffect(() => {
    const revisions = {
      draft: draftRevision,
      references: referenceRevision,
    }
    setSeenRevisions((previous) => {
      const next = { ...previous }
      let changed = false
      for (const area of ["draft", "references"] as const) {
        const revision = revisions[area]
        if (
          revision !== undefined &&
          (previous[area] === undefined || previewView === area) &&
          previous[area] !== revision
        ) {
          next[area] = revision
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [draftRevision, referenceRevision, previewView])
  const openProjectFiles = (path?: string) =>
    openPreview(isAnalysis ? "input" : "draft", path)
  const configure = useMutation({
    mutationFn: () =>
      Llm4AdAutodesignService.prepareTask({
        sessionId: session.id,
        requestBody: {
          project_id: projectId ?? session.project_id ?? undefined,
          task_id:
            context.data?.task?.status === "uninitialized"
              ? context.data.task.id
              : undefined,
        },
      }),
    onSuccess: async (result) => {
      queryClient.setQueryData(
        autoDesignKeys.session(session.id),
        result.session,
      )
      await Promise.all([
        refresh(),
        queryClient.invalidateQueries({ queryKey: taskKeys.allTasks }),
        queryClient.invalidateQueries({ queryKey: ["listProjects"] }),
        queryClient.invalidateQueries({ queryKey: ["getTask"] }),
      ])
      toast.success(t("autodesign.readyToConfigure"))
      if (onOpenTask) onOpenTask(result.task)
      else
        void navigate({
          to: "/evolution",
          search: autoDesignTaskSearch(result.task),
        })
    },
    onError: () => {
      toast.error(t("autodesign.actionFailed"))
      void refresh()
    },
  })
  const openedRun = useRef<string | null>(null)
  const runningTask = context.data?.family?.find(
    (member) => member.id === context.data?.running_task_id,
  )
  useEffect(() => {
    if (taskId || !runningTask || openedRun.current === runningTask.id) return
    if (!isAutoDesignExecutionLocked(runningTask.status)) return
    openedRun.current = runningTask.id
    if (onOpenTask) onOpenTask(runningTask)
    else
      void navigate({
        to: "/evolution",
        search: autoDesignTaskSearch(runningTask),
      })
  }, [taskId, runningTask, onOpenTask, navigate])
  const locked = Boolean(
    context.data?.editing_locked ||
      isAutoDesignExecutionLocked(context.data?.task?.status) ||
      isAutoDesignExecutionLocked(runningTask?.status),
  )
  useLayoutEffect(() => {
    const root = frame.current
    if (locked || !root) return
    const resize = () => {
      if (root.clientWidth > 0) setWidth(root.clientWidth)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    resize()
    return () => observer.disconnect()
  }, [locked])
  const busy = Boolean(
    locked ||
      saving ||
      settingsBusy ||
      editing ||
      request ||
      configure.isPending ||
      child.pending ||
      context.isError ||
      report.status === "running",
  )
  const discussion = useDesignDiscussion({
    sessionId: session.id,
    taskId,
    context: context.data,
    notes: fileDraft.notes,
    blocked: unsaved || saving || configure.isPending || child.pending,
    busy,
    onStage: () => {
      previewTrigger.current = null
      setPreviewView(null)
      setAnnotationPath("")
      closeInspector()
    },
  })
  const projectStatus = (
    <AutoDesignStatusBadge
      loading={context.isPending || files.isPending}
      unavailable={context.isError || files.isError}
      unsaved={unsaved}
      hasFiles={projectFiles.length > 0}
      validationCurrent={current}
      report={report}
      task={
        context.data?.family?.find(
          (member) => member.id === context.data?.running_task_id,
        ) ?? context.data?.task
      }
      onRetry={() => void refresh()}
    />
  )
  if (locked) {
    const runningId = context.data?.running_task_id ?? context.data?.task?.id
    return (
      <Alert>
        <AlertCircle />
        <AlertTitle className="flex flex-wrap items-center gap-2">
          <span>{t("autodesign.runningLockedTitle")}</span>
          {projectStatus}
        </AlertTitle>
        <AlertDescription>
          {headerAction}
          <span>{t("autodesign.runningLockedHint")}</span>
          {runningId && session.project_id && (
            <Button variant="outline" asChild>
              <Link
                to="/evolution"
                search={{ projectId: session.project_id, taskId: runningId }}
              >
                {t("autodesign.openTask")}
              </Link>
            </Button>
          )}
        </AlertDescription>
      </Alert>
    )
  }
  const workLabel = t(
    isAnalysis
      ? "autodesign.studio.analysis"
      : welcome === "start"
        ? "autodesign.guided.briefHint"
        : "autodesign.studio.build",
  )
  const artifacts = (context.data?.studio ?? {}) as DesignPublications
  const clearRequest = (id: string) => {
    if (outstanding.current !== id) return
    outstanding.current = null
    setRequest(null)
    void refresh()
  }
  const ask = (prompt: string) => {
    if (!prompt.trim() || busy || outstanding.current || unsaved) {
      toast.info(t("autodesign.studio.busy"))
      return false
    }
    if (!session.analysis_provider_id || !session.analysis_model_name) {
      toast.info(t("autodesign.studio.chooseModel"))
      setSettings("model")
      return false
    }
    const id = crypto.randomUUID()
    outstanding.current = id
    setRequest({ id, prompt })
    setPreviewView(null)
    setAnnotationPath("")
    if (inspecting) closeInspector()
    return true
  }
  const inspect = (id?: string) => {
    evolution.setActiveTab(id ? "overview" : "insights")
    evolution.setIsViewingParams(false)
    evolution.setIsConfiguring(false)
    evolution.setTaskView("workbench")
    if (id) evolution.requestFocusNode(id, true)
  }
  const props: DesignStudioProps | undefined = context.data
    ? {
        session,
        context: context.data,
        artifacts,
        busy,
        onAsk: ask,
        onDiscuss: discussion.discuss,
        onMemory: () => showMemory(true),
        onReports: taskId ? () => inspect() : undefined,
        onFocusNode: taskId ? inspect : undefined,
        onChild: (input) => {
          if (!busy && bound?.id === input.taskId)
            child.select({
              ...input,
              name: bound.name,
              sessionId: session.id,
              revision: context.data?.studio_revision,
            })
        },
      }
    : undefined
  const maximum = narrow ? width : width - 386 - RESEARCH_RAIL_DIVIDER_WIDTH
  const fileLocked =
    saving ||
    settingsBusy ||
    configure.isPending ||
    context.isError ||
    report.status === "running"
  const mobileInspector = narrow && inspecting
  return (
    <div
      ref={frame}
      data-testid="design-workspace"
      className={cn(
        "ad-workspace arc-shell relative flex h-full min-h-0 min-w-0 overflow-hidden rounded-xl bg-background",
        researchRailDragSurface,
        narrow && "[&_[data-research-divider]]:hidden",
      )}
    >
      <div
        inert={mobileInspector}
        className="ad-conversation flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border border-border/60"
      >
        {context.isPending ? (
          <div className="space-y-3 p-3">
            {headerAction}
            <p role="status">{t("common.loading")}</p>
          </div>
        ) : context.isError && !context.data ? (
          <Alert variant="destructive">
            <AlertDescription>
              {headerAction}
              {t("autodesign.contextFailed")}
              <Button variant="outline" onClick={() => void context.refetch()}>
                {t("common.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <PaperNativeRuntime
            workspaceId={session.id}
            renderAttachments={(node, onRead) => (
              <AnalysisAttachments
                node={node}
                sessionId={session.id}
                onRead={onRead}
                onDiscuss={busy || unsaved ? undefined : discussion.discuss}
              />
            )}
            conversationFirst
            stage="autodesign"
            modelReady={Boolean(
              session.analysis_provider_id && session.analysis_model_name,
            )}
            prerequisiteReady
            profileKey={autoDesignModelProfile(session)}
            artifactPaths={
              isAnalysis ? [] : projectFiles.map((file) => file.path)
            }
            modelName={session.analysis_model_name}
            modelProviderId={session.analysis_provider_id}
            contextWindowTokens={session.analysis_context_window_tokens}
            maxOutputTokens={session.analysis_max_output_tokens}
            conversationPreferences={session.conversation_preferences ?? {}}
            composerContext={discussion.attachment}
            onRemoveDiscussion={discussion.accepted}
            pendingRequest={request}
            onRequestAccepted={clearRequest}
            onRequestCancelled={clearRequest}
            onConversationState={(conversation) => {
              setSettingsBusy(conversation.isProcessing === true)
              setEditing(conversation.editing === true)
            }}
            onConfigureModel={() => {
              if (!settingsBusy && !locked) setSettings("model")
            }}
            onConfigurePreferences={() => {
              if (!settingsBusy && !locked) setSettings("preferences")
            }}
            onOpenArtifact={openProjectFiles}
            onConversationRewind={() => void refresh()}
            headerAction={
              <>
                <strong className="ad-agent-name">
                  <Sparkles aria-hidden="true" />
                  {t("autodesign.guided.assistant")}
                </strong>
                <AutoDesignMemoryDialog
                  open={memory}
                  onOpenChange={showMemory}
                  task={context.data?.task}
                  projectId={projectId ?? session.project_id}
                />
                {headerAction}
                {narrow && (
                  <Button
                    data-testid="design-inspect"
                    ref={inspectTrigger}
                    variant="outline"
                    size="sm"
                    aria-expanded={mobileInspector}
                    onClick={() => setInspecting(true)}
                  >
                    <PanelRightOpen />
                    {t(
                      isAnalysis
                        ? "autodesign.guided.analysis"
                        : "autodesign.guided.build",
                    )}
                  </Button>
                )}
              </>
            }
            composerAction={
              <InputGroupButton
                type="button"
                size="icon-sm"
                variant="ghost"
                className="rounded-full"
                data-testid="design-attach"
                disabled={fileLocked}
                title={t("autodesign.uploadMaterials")}
                aria-label={t("autodesign.uploadMaterials")}
                onClick={() => uploadInput.current?.click()}
              >
                <Paperclip aria-hidden="true" />
              </InputGroupButton>
            }
            guidance={guidance}
          />
        )}
      </div>
      <div
        ref={inspector}
        inert={narrow && !inspecting}
        className={cn(
          !narrow ? "contents" : "ad-mobile-inspector",
          mobileInspector && "is-open",
        )}
      >
        <ResearchRightRail
          label={workLabel}
          toggleLabel={t(
            rightCollapsed
              ? "evolution.expandPanel"
              : "evolution.collapsePanel",
          )}
          dragTitle={t("autodesign.studio.resize")}
          width={narrow ? width : pane || Math.round(width * 0.62)}
          minWidth={narrow ? width : 380}
          maxWidth={maximum}
          collapsed={!narrow && rightCollapsed}
          onWidthChange={setPane}
          onToggle={() => setRightCollapsed((value) => !value)}
        >
          <ProposalPaneReadability className="ad-studio bg-background">
            <header className="ad-project">
              {narrow && (
                <Button
                  ref={backButton}
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("autodesign.guided.back")}
                  onClick={closeInspector}
                >
                  <ArrowLeft />
                </Button>
              )}
              <div className="min-w-0 flex-1">
                <h2 title={bound?.name || session.title}>
                  {bound?.name || session.title}
                </h2>
                <div className="ad-project-info">
                  <span className="ad-work-label">{workLabel}</span>
                  {bound && (
                    <span className="truncate" title={bound.id}>
                      {bound.tag || bound.id.slice(0, 8)}
                    </span>
                  )}
                  {isAnalysis && bound ? (
                    <Badge
                      variant={
                        bound.status === "failed" ? "destructive" : "secondary"
                      }
                      data-testid="analysis-task-status"
                    >
                      {t(`evolution.taskStatus.${bound.status}`)}
                    </Badge>
                  ) : context.isError ||
                    files.isError ||
                    context.isPending ||
                    files.isPending ? (
                    projectStatus
                  ) : null}
                </div>
              </div>
              <ProposalPaneFontControls />
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("autodesign.studio.history")}
                title={t("autodesign.studio.history")}
                ref={historyTrigger}
                data-testid="design-open-history"
                onClick={() => showHistory(true)}
              >
                <History />
              </Button>
              <DesignFilesMenu
                triggerRef={fileMenuTrigger}
                sessionId={session.id}
                resultTaskId={isAnalysis ? bound?.id : undefined}
                project={{
                  area: "draft",
                  files: projectFiles,
                  loading: files.isPending,
                  failed: files.isError,
                  updated:
                    draftRevision !== undefined &&
                    seenRevisions.draft !== undefined &&
                    draftRevision !== seenRevisions.draft,
                }}
                references={{
                  area: "references",
                  files: references.data?.files ?? [],
                  loading: references.isPending,
                  failed: references.isError,
                  updated:
                    referenceRevision !== undefined &&
                    seenRevisions.references !== undefined &&
                    referenceRevision !== seenRevisions.references,
                }}
                unsaved={unsavedPaths}
                notes={fileDraft.notes.items[0].length}
                disabled={fileLocked}
                onUpload={() => uploadInput.current?.click()}
                onInspect={(area, path) => {
                  openPreview(area, path)
                  // The closing popover can outlive a quickly dismissed preview.
                  previewTrigger.current = fileMenuTrigger.current
                }}
              />
            </header>
            {unsaved && (
              <button
                type="button"
                className="ad-unsaved"
                onClick={() => openProjectFiles(unsavedPaths[0])}
              >
                {t("autodesign.guided.unsaved")} ·{" "}
                {t("autodesign.guided.review")}
              </button>
            )}
            {props ? (
              isAnalysis ? (
                <DesignAnalysis {...props} processing={settingsBusy} />
              ) : (
                <DesignBuild
                  {...props}
                  report={report}
                  files={projectFiles}
                  ready={current}
                  dirty={unsaved}
                  onOpenFile={openProjectFiles}
                  onAnnotateFile={setAnnotationPath}
                  references={references.data?.files}
                  onOpenReferences={(path) => openPreview("references", path)}
                  onAddReference={() => uploadInput.current?.click()}
                  onSetup={() => {
                    if (current && !busy && !unsaved) configure.mutate()
                  }}
                  onEditBrief={(initial) =>
                    setBrief({
                      initial,
                      revision: props.context.studio_revision ?? "",
                      taskId: props.context.task?.id,
                    })
                  }
                  onParameters={() => {
                    if (!props.context.task || busy) return
                    if (onOpenTask) onOpenTask(props.context.task)
                    else
                      void navigate({
                        to: "/evolution",
                        search: autoDesignTaskSearch(props.context.task),
                      })
                  }}
                />
              )
            ) : (
              <p role="status" className="m-4 text-sm text-muted-foreground">
                {t(
                  context.isError
                    ? "autodesign.contextFailed"
                    : "common.loading",
                )}
              </p>
            )}
          </ProposalPaneReadability>
        </ResearchRightRail>
      </div>
      <Input
        ref={uploadInput}
        type="file"
        multiple
        accept={AUTO_DESIGN_REFERENCE_ACCEPT}
        className="hidden"
        aria-label={t("autodesign.uploadMaterials")}
        disabled={fileLocked}
        onChange={(event) => {
          const selectedFiles = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ""
          if (
            selectedFiles.some((file) => !isAutoDesignReferenceName(file.name))
          )
            toast.error(t("autodesign.textDocumentsOnly"))
          else if (selectedFiles.length) upload.mutate(selectedFiles)
        }}
      />
      {annotationPath && !isAnalysis && (
        <DesignFileNotes
          sessionId={session.id}
          path={annotationPath}
          selectPath={setAnnotationPath}
          onDismiss={() => setAnnotationPath("")}
          files={projectFiles}
          savedDraft={fileDraft.notes}
          file={annotationSource.isError ? undefined : annotationSource.data}
          loading={annotationSource.isPending}
          dirtyPaths={unsavedPaths}
          blocked={busy || files.isError}
          onAsk={discussion.stageNotes}
        />
      )}
      {previewView && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value && !filesSaving) setPreviewView(null)
          }}
        >
          <DialogContent
            data-testid="design-file-window"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const origin = previewTrigger.current
              if (!origin) return
              const target = origin.isConnected
                ? origin
                : fileMenuTrigger.current
              target?.focus({ preventScroll: true })
            }}
            className="ad-file-window flex flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl"
            aria-describedby={undefined}
          >
            <DialogTitle className="shrink-0 border-b px-4 py-3 pr-10 text-base">
              {t(`autodesign.guided.areas.${previewView}`)}
            </DialogTitle>
            <div className="min-h-0 flex-1">
              <AutoDesignFileBrowser
                sessionId={session.id}
                area={previewView}
                taskId={
                  previewView === "input" || previewView === "run"
                    ? bound?.id
                    : undefined
                }
                projectPath={context.data?.selected_project_path}
                draft={previewView === "draft" ? fileDraft : undefined}
                selectedPath={paths[previewView] ?? null}
                onSelectedPathChange={(path) =>
                  setPaths((previous) => ({ ...previous, [previewView]: path }))
                }
                disabled={fileLocked || (previewView === "draft" && isAnalysis)}
                busy={busy}
                onAsk={
                  previewView === "draft" && !isAnalysis
                    ? discussion.stageNotes
                    : undefined
                }
                onSavingChange={setFilesSaving}
                onUploadReferences={() => uploadInput.current?.click()}
                uploading={upload.isPending}
              />
            </div>
          </DialogContent>
        </Dialog>
      )}
      {brief && (
        <DesignBriefEditor
          {...brief}
          current={artifacts.design_brief}
          sessionId={session.id}
          disabled={busy}
          onClose={() => setBrief(undefined)}
        />
      )}
      {history && (
        <AutoDesignBuildHistory
          taskId={bound?.id ?? taskId ?? ""}
          sessionId={session.id}
          onBranch={busy || unsaved || !taskId ? undefined : child.branch}
          onClose={() => {
            showHistory(false)
            requestAnimationFrame(() =>
              historyTrigger.current?.focus({ preventScroll: true }),
            )
          }}
        />
      )}
      {child.dialog}
      <AutoDesignSettings
        session={session}
        kind={settings}
        disabled={settingsBusy || locked || report.status === "running"}
        onClose={() => setSettings(null)}
      />
    </div>
  )
}
