import {
  AlertCircle,
  AlertTriangle,
  FileCheck2,
  Loader2,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Upload,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import type {
  PaperConversationPreferences,
  PaperRuntimeSessionCreate,
  ProposalStageState,
} from "@/client"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Textarea } from "@/components/ui/textarea"
import { useEmbeddedAuthSession } from "@/hooks/useEmbeddedAuthSession"
import { useEmbeddedModelBinding } from "@/hooks/useEmbeddedModelBinding"
import {
  useInvalidatePaperWorkflowStage,
  usePaperRuntimeSession,
} from "@/hooks/usePapers"
import {
  cssColorToHslChannels,
  observeEmbeddedTheme,
} from "@/lib/embeddedAppearance"
import {
  type ResearchAgentProgress,
  researchAgentProgressSchema,
} from "@/lib/researchAgentProgress"
import { cn } from "@/lib/utils"
import { authFetch } from "@/utils/auth"

type PaperWorkflowStage = PaperRuntimeSessionCreate["workflow_stage"]

type PaperNativeRuntimeProps = {
  workspaceId: string
  autoWorkflow?: boolean
  onAgentProgress?: (progress: ResearchAgentProgress) => void
  pendingRequest?: { id: string; prompt: string } | null
  onRequestAccepted?: (id: string) => void
  stage: PaperWorkflowStage
  modelReady: boolean
  prerequisiteReady: boolean
  profileKey: string
  artifactPaths: string[]
  stageState?: ProposalStageState
  modelName: string | null
  modelProviderId: string | null
  contextWindowTokens: number
  maxOutputTokens: number
  conversationPreferences: PaperConversationPreferences
  onConfigureModel: () => void
  onConfigurePreferences: () => void
  showProjectContextPrompt?: boolean
  onUploadProjectContext?: () => void
  onSkipProjectContext?: () => void
  onOpenArtifact: (path: string) => void
  arxivIntake?: boolean
  onConversationRewind?: () => void
  headerAction?: ReactNode
  conversationFirst?: boolean
  guidance?: {
    title: string
    description: string
    examples: string[]
  }
}

function ProjectContextPrompt({
  className,
  onUpload,
  onSkip,
}: {
  className: string
  onUpload: () => void
  onSkip: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      className={cn(
        "flex flex-col gap-3 sm:flex-row sm:items-center",
        className,
      )}
    >
      <div className="min-w-0 flex-1 text-left">
        <p className="text-sm font-semibold text-foreground">
          {t("paper.source.projectContext.title")}
        </p>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          {t("paper.source.projectContext.description")}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button size="sm" variant="outline" onClick={onUpload}>
          <Upload data-icon="inline-start" />
          {t("paper.source.projectContext.upload")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onSkip}>
          {t("paper.source.projectContext.skip")}
        </Button>
      </div>
    </div>
  )
}

const EMBEDDED_COLOR_TOKENS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
] as const

export default function PaperNativeRuntime({
  workspaceId,
  autoWorkflow = false,
  onAgentProgress,
  pendingRequest,
  onRequestAccepted,
  stage,
  modelReady,
  prerequisiteReady,
  profileKey,
  artifactPaths,
  stageState,
  modelName,
  modelProviderId,
  contextWindowTokens,
  maxOutputTokens,
  conversationPreferences,
  onConfigureModel,
  onConfigurePreferences,
  showProjectContextPrompt = false,
  onUploadProjectContext,
  onSkipProjectContext,
  onOpenArtifact,
  arxivIntake = false,
  onConversationRewind,
  headerAction,
  guidance,
  conversationFirst = false,
}: PaperNativeRuntimeProps) {
  const { t, i18n } = useTranslation()
  const [loadedFrameKey, setLoadedFrameKey] = useState<string | null>(null)
  const [arxivQuery, setArxivQuery] = useState("")
  const frameRef = useRef<HTMLIFrameElement>(null)
  const modelBinding = useMemo(
    () => ({
      provider_id: modelProviderId ?? "",
      model_name: modelName ?? "",
      context_window_tokens: contextWindowTokens,
      max_output_tokens: maxOutputTokens,
    }),
    [modelProviderId, modelName, contextWindowTokens, maxOutputTokens],
  )
  const {
    metadata: modelMetadata,
    selectModel,
    modelUpdating,
    selectPreferences,
    preferencesUpdating,
  } = useEmbeddedModelBinding(
    workspaceId,
    modelBinding,
    conversationPreferences,
  )
  const { mutate: invalidateStage } =
    useInvalidatePaperWorkflowStage(workspaceId)
  const session = usePaperRuntimeSession(
    workspaceId,
    autoWorkflow
      ? stage === "rebuttal_baseline" ||
        stage === "autorebuttal" ||
        stage === "ac_summary"
        ? "rebuttal_baseline"
        : "formatting"
      : stage,
    modelReady && (autoWorkflow || prerequisiteReady),
    profileKey,
    autoWorkflow,
  )
  const frameKey = session.data
    ? `${session.data.session_id}:${session.data.runtimeProfileKey}`
    : null
  const frameReady = frameKey !== null && frameKey === loadedFrameKey
  const progressListener = useRef(onAgentProgress)
  progressListener.current = onAgentProgress
  const pendingProgress = useRef<ResearchAgentProgress | null>(null)
  useEffect(() => {
    pendingProgress.current = null
    if (!autoWorkflow || !session.data?.session_id) return
    const sessionId = session.data.session_id
    const url = `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${workspaceId}/runtime-progress`
    let disposed = false
    let saving = false
    const refreshProgress = async () => {
      if (disposed || saving) return
      const progress = pendingProgress.current
      saving = true
      pendingProgress.current = null
      try {
        const response = await authFetch(
          url,
          progress
            ? {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(progress),
              }
            : undefined,
        )
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const parsed = researchAgentProgressSchema.safeParse(
          (await response.json()).progress,
        )
        if (!disposed && parsed.success && parsed.data.sessionId === sessionId)
          progressListener.current?.(parsed.data)
      } catch {
        if (!disposed && progress && !pendingProgress.current)
          pendingProgress.current = progress
      } finally {
        saving = false
      }
    }
    void refreshProgress()
    const timer = window.setInterval(() => void refreshProgress(), 2000)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [autoWorkflow, workspaceId, session.data?.session_id])
  useEmbeddedAuthSession(
    frameRef,
    async () => {
      const response = await authFetch(
        `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${workspaceId}/runtime-session/renew`,
        { method: "POST" },
      )
      if (!response.ok)
        throw Object.assign(new Error("Session renewal failed"), {
          status: response.status,
        })
      const renewal = await response.json()
      if (renewal.renewed === false) {
        await session.refetch({ cancelRefetch: false, throwOnError: true })
      }
    },
    Boolean(session.data),
  )
  useEffect(() => {
    if (!frameReady || !pendingRequest) return
    const dispatch = () =>
      frameRef.current?.contentWindow?.postMessage(
        {
          type: "llm4ad:submit-prompt",
          requestId: pendingRequest.id,
          prompt: pendingRequest.prompt,
        },
        window.location.origin,
      )
    dispatch()
    const timer = window.setInterval(dispatch, 3000)
    return () => window.clearInterval(timer)
  }, [frameReady, pendingRequest])

  useEffect(() => {
    const acknowledge = (event: MessageEvent) => {
      if (
        event.origin !== window.location.origin ||
        event.source !== frameRef.current?.contentWindow
      )
        return
      if (
        event.data?.type === "llm4ad:prompt-accepted" &&
        event.data.requestId === pendingRequest?.id
      )
        onRequestAccepted?.(event.data.requestId)
    }
    window.addEventListener("message", acknowledge)
    return () => window.removeEventListener("message", acknowledge)
  }, [pendingRequest, onRequestAccepted])
  const submitArxivQuery = () => {
    const query = arxivQuery.trim()
    if (!query || !frameReady) return
    frameRef.current?.contentWindow?.postMessage(
      {
        type: "llm4ad:submit-prompt",
        prompt: t("paper.source.arxivPrompt", { query }),
      },
      window.location.origin,
    )
    setArxivQuery("")
  }
  const stageTitle =
    guidance?.title ??
    (autoWorkflow
      ? t("paper.agentProgress.coordinator")
      : t(`paper.workflow.stage.${stage}`))
  const stageDescription =
    guidance?.description ??
    (autoWorkflow
      ? t("paper.agentProgress.description")
      : t(`paper.workflow.stage.${stage}Hint`))
  const stageExamples = useMemo(() => {
    const translated =
      guidance?.examples ??
      (autoWorkflow
        ? t(
            `paper.agentProgress.${stage === "rebuttal_baseline" || stage === "autorebuttal" || stage === "ac_summary" ? "rebuttalExamples" : "proposalExamples"}`,
            { returnObjects: true },
          )
        : undefined) ??
      t(`paper.workflow.stage.${stage}Examples`, {
        returnObjects: true,
      })
    return Array.isArray(translated)
      ? translated
          .filter((example): example is string => typeof example === "string")
          .slice(0, 3)
      : []
  }, [autoWorkflow, guidance?.examples, stage, t])
  const needsRevision = stageState?.status === "needs_revision"
  const showRevisionSummary =
    needsRevision && !autoWorkflow && stage !== "autorebuttal"
  const revisionTitle = t(
    stage === "rebuttal_baseline"
      ? "paper.runtime.rebuttalBaselineRevisionRequired"
      : "paper.runtime.revisionRequired",
  )
  const revisionFindingCount = stageState?.findings?.length ?? 0

  const syncAppearance = useCallback(() => {
    const target = frameRef.current?.contentWindow
    if (!target) return
    const root = document.documentElement
    const theme = root.classList.contains("dark") ? "dark" : "light"
    const embeddedRoot = frameRef.current?.contentDocument?.documentElement
    if (embeddedRoot) embeddedRoot.style.colorScheme = theme
    const computed = window.getComputedStyle(root)
    const tokens = EMBEDDED_COLOR_TOKENS.reduce<Record<string, string>>(
      (result, name) => {
        const value = computed.getPropertyValue(name).trim()
        const channels = cssColorToHslChannels(value)
        if (channels) result[name] = channels
        return result
      },
      {},
    )
    tokens["--radius"] = computed.getPropertyValue("--radius").trim()
    target.postMessage(
      {
        type: "llm4ad:appearance",
        theme,
        language: i18n.resolvedLanguage ?? i18n.language,
        fontFamily: window.getComputedStyle(document.body).fontFamily,
        stageTitle,
        stage,
        stageDescription,
        stageExamples,
        ...modelMetadata,
        modelUpdating: modelMetadata.modelUpdating || session.isFetching,
        tokens,
      },
      window.location.origin,
    )
  }, [
    i18n.language,
    i18n.resolvedLanguage,
    stageDescription,
    stageExamples,
    stage,
    stageTitle,
    modelMetadata,
    session.isFetching,
  ])

  useEffect(() => {
    if (frameReady) syncAppearance()
  }, [frameReady, syncAppearance])

  useEffect(() => {
    const observer = new MutationObserver(syncAppearance)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    })
    return () => observer.disconnect()
  }, [syncAppearance])

  useEffect(() => {
    if (!frameReady) return
    const embeddedRoot = frameRef.current?.contentDocument?.documentElement
    if (!embeddedRoot) return
    return observeEmbeddedTheme(
      document.documentElement,
      embeddedRoot,
      syncAppearance,
    )
  }, [frameReady, syncAppearance])

  useEffect(() => {
    const handleConversationRewind = (event: MessageEvent) => {
      if (
        event.origin !== window.location.origin ||
        event.source !== frameRef.current?.contentWindow
      ) {
        return
      }
      if (event.data?.type === "llm4ad:agent-progress") {
        const parsed = researchAgentProgressSchema.safeParse(
          event.data.progress,
        )
        if (
          parsed.success &&
          parsed.data.sessionId === session.data?.session_id
        ) {
          const progress = session.data?.run_id
            ? {
                ...parsed.data,
                runId: session.data.run_id,
                agents: parsed.data.agents.map((step) => ({
                  ...step,
                  runId: session.data!.run_id!,
                })),
              }
            : parsed.data
          if (autoWorkflow) pendingProgress.current = progress
          onAgentProgress?.(progress)
        }
        return
      }
      if (event.data?.type === "llm4ad:update-model-binding") {
        if (!modelUpdating && !preferencesUpdating)
          selectModel(event.data.binding)
        return
      }
      if (event.data?.type === "llm4ad:update-preferences") {
        if (!modelUpdating && !preferencesUpdating)
          selectPreferences(event.data.preferences)
        return
      }
      if (event.data?.type !== "llm4ad:conversation-rewound") return
      if (onConversationRewind) {
        onConversationRewind()
        return
      }
      invalidateStage({
        workflow_stage: autoWorkflow
          ? stage === "rebuttal_baseline" ||
            stage === "autorebuttal" ||
            stage === "ac_summary"
            ? "rebuttal_baseline"
            : "formatting"
          : stage,
        expected_iteration: autoWorkflow ? undefined : stageState?.iteration,
      })
    }
    window.addEventListener("message", handleConversationRewind)
    return () => window.removeEventListener("message", handleConversationRewind)
  }, [
    invalidateStage,
    autoWorkflow,
    onAgentProgress,
    session.data?.session_id,
    session.data?.run_id,
    onConversationRewind,
    stage,
    stageState?.iteration,
    modelUpdating,
    selectModel,
    preferencesUpdating,
    selectPreferences,
  ])

  if (!modelReady || (!prerequisiteReady && !autoWorkflow)) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center p-8">
        <div className="max-w-lg border-y bg-background/70 px-8 py-10 text-center shadow-sm">
          {!conversationFirst && (
            <AlertCircle className="mx-auto size-8 text-muted-foreground" />
          )}
          <h2 className="mt-4 font-serif text-xl font-semibold text-pretty">
            {conversationFirst
              ? stageTitle
              : t(
                  modelReady
                    ? "paper.runtime.prerequisiteTitle"
                    : "paper.runtime.modelTitle",
                )}
          </h2>
          <p className="mt-3 text-[15px] leading-7 text-muted-foreground">
            {conversationFirst
              ? stageDescription
              : t(
                  modelReady
                    ? "paper.runtime.prerequisiteDescription"
                    : "paper.runtime.modelDescription",
                )}
          </p>
          {conversationFirst && (
            <p className="mt-4 text-sm leading-6 text-muted-foreground">
              {t("paper.proposalStart.modelHint")}
            </p>
          )}
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {headerAction}
            {!modelReady && (
              <Button onClick={onConfigureModel}>
                <Settings2 className="size-3.5" />
                {t("paper.model.configure")}
              </Button>
            )}
            <Button variant="outline" onClick={onConfigurePreferences}>
              <SlidersHorizontal className="size-3.5" />
              {t("paper.preferences.configure")}
            </Button>
          </div>
          {showProjectContextPrompt &&
            onUploadProjectContext &&
            onSkipProjectContext && (
              <ProjectContextPrompt
                className="mt-6 border-t pt-5"
                onUpload={onUploadProjectContext}
                onSkip={onSkipProjectContext}
              />
            )}
        </div>
      </div>
    )
  }

  if (session.isError) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center p-8">
        <div className="max-w-lg border-y bg-background/70 px-8 py-10 text-center shadow-sm">
          <AlertCircle className="mx-auto size-8 text-destructive" />
          <h2 className="mt-4 font-serif text-xl font-semibold">
            {t("paper.runtime.unavailableTitle")}
          </h2>
          <p className="mt-3 text-[15px] leading-7 text-muted-foreground">
            {t("paper.runtime.unavailableDescription")}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {headerAction}
            <Button size="sm" variant="outline" onClick={onConfigureModel}>
              <Settings2 className="size-3.5" />
              {t("paper.model.configure")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void session.refetch()}
            >
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const artifactSummary = artifactPaths.length
    ? t("paper.runtime.artifactCount", { count: artifactPaths.length })
    : t("paper.runtime.artifactPending")
  const compactHeader = stage === "autodesign"

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {!conversationFirst && (
        <header
          className={cn(
            "flex shrink-0 flex-wrap items-start gap-4 border-b bg-card/40 px-5 py-3.5",
            compactHeader && "items-center gap-2 bg-background py-3",
          )}
        >
          <div
            className={cn(
              "min-w-0 flex-1",
              !compactHeader && "border-l-2 border-primary/65 pl-3.5",
            )}
          >
            <h2
              className={cn(
                "text-lg font-semibold tracking-tight text-pretty",
                compactHeader ? "text-base" : "font-serif",
              )}
            >
              {stageTitle}
            </h2>
            <p
              className={cn(
                "mt-1 max-w-2xl text-sm leading-5 text-muted-foreground",
                compactHeader && "sr-only",
              )}
            >
              {stageDescription}
            </p>
          </div>
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
            {headerAction}
            {showRevisionSummary && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-9 max-w-56 gap-2 border-amber-500/40 bg-amber-500/10 px-3 text-sm text-amber-800 hover:bg-amber-500/15 hover:text-amber-900 dark:text-amber-200 dark:hover:text-amber-100"
                    aria-label={`${revisionTitle}，${t("paper.runtime.revisionDetails")}`}
                  >
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span className="truncate">{revisionTitle}</span>
                    {revisionFindingCount > 0 && (
                      <span className="grid min-w-5 shrink-0 place-items-center rounded-full bg-amber-500/20 px-1.5 text-xs font-semibold tabular-nums">
                        {revisionFindingCount}
                      </span>
                    )}
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  sideOffset={8}
                  className="max-h-[min(32rem,75vh)] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto p-0"
                >
                  <div className="sticky top-0 flex items-start gap-2.5 border-b bg-popover/95 px-4 py-3 backdrop-blur">
                    <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="size-4" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold leading-5">
                        {revisionTitle}
                      </p>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                        {t("paper.runtime.revisionDetailsDescription")}
                      </p>
                    </div>
                  </div>
                  <div className="space-y-4 px-4 py-4 text-sm">
                    {stageState.summary && (
                      <p className="whitespace-pre-wrap break-words leading-5 text-foreground/90">
                        {stageState.summary}
                      </p>
                    )}
                    {revisionFindingCount > 0 && (
                      <ul className="space-y-3 border-t pt-4 text-muted-foreground">
                        {stageState.findings?.map((finding, index) => (
                          <li
                            key={`${index}-${finding}`}
                            className="flex gap-2.5 leading-6"
                          >
                            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
                            <span className="min-w-0 whitespace-pre-wrap break-words">
                              {finding}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </PopoverContent>
              </Popover>
            )}
            {!compactHeader && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-9 gap-2 px-3 text-sm"
                disabled={artifactPaths.length === 0}
                onClick={() =>
                  artifactPaths[0] && onOpenArtifact(artifactPaths[0])
                }
                title={artifactPaths.join("\n") || artifactSummary}
              >
                <FileCheck2 className="size-3.5" />
                {artifactSummary}
              </Button>
            )}
          </div>
        </header>
      )}
      {showProjectContextPrompt &&
        onUploadProjectContext &&
        onSkipProjectContext && (
          <ProjectContextPrompt
            className="shrink-0 border-b bg-muted/10 px-5 py-3"
            onUpload={onUploadProjectContext}
            onSkip={onSkipProjectContext}
          />
        )}
      {arxivIntake && (
        <div className="shrink-0 border-b bg-card/40 px-5 py-4">
          <div className="mx-auto max-w-3xl">
            <div className="flex items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                <Search className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="font-serif text-base font-semibold">
                  {t("paper.source.arxivTitle")}
                </h3>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">
                  {t("paper.source.arxivDescription")}
                </p>
              </div>
            </div>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <Textarea
                value={arxivQuery}
                onChange={(event) => setArxivQuery(event.target.value)}
                placeholder={t("paper.source.arxivPlaceholder")}
                className="min-h-20 flex-1 resize-y text-sm"
              />
              <Button
                type="button"
                className="shrink-0"
                disabled={!frameReady || !arxivQuery.trim()}
                onClick={submitArxivQuery}
              >
                <Search data-icon="inline-start" />
                {t("paper.source.arxivSearch")}
              </Button>
            </div>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {(!session.data || !frameReady) && (
          <div className="absolute inset-0 z-10 grid place-items-center bg-background">
            <div className="flex items-center gap-3 font-serif text-base text-muted-foreground">
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              {t("paper.runtime.starting")}
            </div>
          </div>
        )}
        {session.data && (
          <iframe
            ref={frameRef}
            key={frameKey}
            src={session.data.runtime_url}
            title={t("paper.runtime.title")}
            className="h-full min-h-0 w-full border-0 bg-background"
            sandbox="allow-forms allow-same-origin allow-scripts"
            allow="clipboard-read; clipboard-write"
            onLoad={() => {
              setLoadedFrameKey(frameKey)
              syncAppearance()
            }}
          />
        )}
      </div>
    </div>
  )
}
