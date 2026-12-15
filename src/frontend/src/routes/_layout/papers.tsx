import { createFileRoute, useNavigate } from "@tanstack/react-router"
import {
  ArrowRight,
  BookOpen,
  Calendar,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  FileCheck2,
  FileText,
  GitBranch,
  ListChecks,
  Loader2,
  MessagesSquare,
  Microscope,
  Pencil,
  PenLine,
  Plus,
  Rocket,
  Save,
  ScanSearch,
  Search,
  Settings2,
  Sparkles,
  Target,
  Trash2,
  Upload,
  WifiOff,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import ReactMarkdown from "react-markdown"
import {
  type Layout,
  Group as ResizableGroup,
  Panel as ResizablePanel,
  Separator as ResizableSeparator,
  usePanelRef,
} from "react-resizable-panels"
import { toast } from "sonner"
import {
  type PaperRegion,
  PaperRegionsService,
  type ProposalStageState,
  type ProviderResponse,
} from "@/client"
import { AgentSettingsDialog } from "@/components/AgentBridge/AgentSettingsDialog"
import ArtifactCodeEditor from "@/components/AutoResearch/ArtifactCodeEditor"
import SourceNavigator, {
  EDITABLE_SUFFIXES,
  PAPER_DIRECTORY_MARKER,
} from "@/components/Common/SourceNavigator"
import WorkflowStepper from "@/components/Common/WorkflowStepper"
import {
  MARKDOWN_REHYPE_PLUGINS,
  MARKDOWN_REMARK_PLUGINS,
  makeMarkdownComponents,
} from "@/components/markdown/markdownComponents"
import AlgorithmStagePanel from "@/components/Paper/AlgorithmStagePanel"
import PaperNativeRuntime, {
  type PaperAgentRequest,
  type PaperConversationState,
} from "@/components/Paper/PaperNativeRuntime"
import PaperProjectCreateDialog, {
  type PaperModelPickerProps,
} from "@/components/Paper/PaperProjectCreateDialog"
import { PaperRegionProvider } from "@/components/Paper/PaperRegionWorkbench"
import { PaperSourceUploadDialog } from "@/components/Paper/PaperSourceFilePicker"
import PaperVersionHistory from "@/components/Paper/PaperVersionHistory"
import {
  proposalDocumentEntryPath,
  useProposalMarkdownComponents,
} from "@/components/Paper/ProposalDocumentPreview"
import ProposalFileDialog, {
  type ProposalFileTarget,
} from "@/components/Paper/ProposalFileDialog"
import ProposalFilesWorkspace from "@/components/Paper/ProposalFilesWorkspace"
import ProposalFinalizationSteps, {
  type ProposalFinalizationBuild,
  type ProposalFinalizationContext,
} from "@/components/Paper/ProposalFinalizationSteps"
import {
  ProposalDecision,
  ProposalGuidancePanel,
  ProposalRoadmap,
} from "@/components/Paper/ProposalGuidancePanel"
import type { PdfReviewProps } from "@/components/Paper/ProposalPdfReview"
import ProposalReviewDialog, {
  type ReviewTab,
} from "@/components/Paper/ProposalReviewDialog"
import ProposalStartExperience, {
  type ProposalStartKind,
} from "@/components/Paper/ProposalStartExperience"
import { ProposalTemplateAsset } from "@/components/Paper/ProposalTemplateAssets"
import { ProposalTemplateDraftBody } from "@/components/Paper/ProposalTemplateDraft"
import ProposalWorkspaceFrame from "@/components/Paper/ProposalWorkspaceFrame"
import RebuttalAnnotations from "@/components/Paper/RebuttalAnnotations"
import type { DiscussionDraft } from "@/components/Paper/RebuttalDiscussion"
import RebuttalSourceDialog from "@/components/Paper/RebuttalSourceDialog"
import { ReplyCheck } from "@/components/Paper/RebuttalStudio"
import RebuttalWorkbench from "@/components/Paper/RebuttalWorkbench"
import ResearchAgentProgressPanel from "@/components/Paper/ResearchAgentProgressPanel"
import TypstLivePreview from "@/components/Paper/TypstLivePreview"
import ResearchDemoCard from "@/components/ResearchDemo/ResearchDemoCard"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { InputGroupButton } from "@/components/ui/input-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useEmbeddedModelBinding } from "@/hooks/useEmbeddedModelBinding"
import { useHljsTheme } from "@/hooks/useHljsTheme"
import { usePaperHeader } from "@/hooks/usePaperHeader"
import { usePaperRegions } from "@/hooks/usePaperRegions"
import {
  useDeletePaperSourcePath,
  useDeletePaperWorkspace,
  usePaperSourceFile,
  usePaperWorkspace,
  usePaperWorkspaces,
  useUpdatePaperSourceFile,
  useUploadPaperSource,
} from "@/hooks/usePapers"
import { usePersistentState } from "@/hooks/usePersistentState"
import { useProposalFinalization } from "@/hooks/useProposalFinalization"
import { ReadingPaneMode } from "@/hooks/useProposalPaneFont"
import { useProposalRender } from "@/hooks/useProposalRender"
import {
  type ProposalTemplateParameters,
  useProposalTemplates,
} from "@/hooks/useProposalTemplates"
import { useProviders } from "@/hooks/useProviders"
import {
  type PaperRegionAgentRequest,
  queuedPaperRegionAgentRequests,
} from "@/lib/paperRegions"
import type { PaperSourcePurpose } from "@/lib/paperSourceUpload"
import { PROJECT_CONTEXT_DIRECTORY } from "@/lib/projectContext"
import {
  type ProposalRenderRevision,
  proposalChapters,
  proposalDraftChapters,
} from "@/lib/proposalDocument"
import { deriveProposalGuidance } from "@/lib/proposalGuidance"
import {
  LEGACY_PROPOSAL_WRITING_LOG_PATH,
  PROPOSAL_WRITING_LOG_PATH,
  parseProposalWritingLog,
} from "@/lib/proposalWritingLog"
import { activeMetadata, mainPaperPath } from "@/lib/rebuttalFlow"
import type { RebuttalStep } from "@/lib/rebuttalTree"
import {
  isResearchStepActive,
  mergeResearchAgentProgress,
  type ResearchAgentProgress,
} from "@/lib/researchAgentProgress"
import { CLAUDE_RUNTIME_PROVIDER_TYPES } from "@/lib/researchModels"
import {
  initialResearchProjectPrompts,
  parseResearchWorkspaceMode,
  type ResearchWorkspaceMode,
} from "@/lib/researchWorkspace"
import { cn, formatDate } from "@/lib/utils"
import { authFetch } from "@/utils/auth"

export const Route = createFileRoute("/_layout/papers")({
  component: PaperProjectsPage,
  validateSearch: (search: Record<string, unknown>) => ({
    workspaceId:
      typeof search.workspaceId === "string" ? search.workspaceId : undefined,
    mode: parseResearchWorkspaceMode(search.mode),
  }),
  head: () => ({ meta: [{ title: "Research Studio - LLM4AD Next" }] }),
})

function PaperProjectsPage() {
  const navigate = useNavigate()
  const { mode, workspaceId } = Route.useSearch()

  useEffect(() => {
    if (!workspaceId) return
    void navigate({
      to: "/papers/$workspaceId",
      params: { workspaceId },
      search: { mode },
      replace: true,
    })
  }, [mode, navigate, workspaceId])

  return (
    <PaperProjectManager
      onOpen={(id, initialPrompt) => {
        if (initialPrompt) initialResearchProjectPrompts.set(id, initialPrompt)
        void navigate({
          to: "/papers/$workspaceId",
          params: { workspaceId: id },
          search: { mode },
        })
      }}
      mode={mode}
    />
  )
}

type PaperSourceContext = {
  path: string
  role: string
  sections: string[]
}
type PaperTool =
  | "formatting"
  | "literature"
  | "rationale"
  | "objectives"
  | "methods"
  | "innovation_plan"
  | "foundation_feasibility"
  | "final_review"
  | "rebuttal_baseline"
  | "autorebuttal"
  | "ac_summary"
  | "discovery_baseline"
  | "discovery_candidates"
  | "discovery_evaluation"
  | "discovery"
  | "reviews"
  | "boundary"
  | "targets"
  | "branch"
type ProposalStage = Extract<
  PaperTool,
  | "formatting"
  | "literature"
  | "rationale"
  | "objectives"
  | "methods"
  | "innovation_plan"
  | "foundation_feasibility"
  | "final_review"
>
type DiscoveryStage = Extract<
  PaperTool,
  | "discovery_baseline"
  | "discovery_candidates"
  | "discovery_evaluation"
  | "discovery"
>
const RESEARCH_WORKSPACE_MODE_ICONS: Record<
  ResearchWorkspaceMode,
  typeof Sparkles
> = {
  proposal: Sparkles,
  manuscript: FileText,
  algorithm: GitBranch,
}

const PAPER_WORKFLOW_STEPS = [
  { key: "formatting", icon: Sparkles },
  { key: "literature", icon: BookOpen },
  { key: "rationale", icon: FileText },
  { key: "objectives", icon: Target },
  { key: "methods", icon: GitBranch },
  { key: "innovation_plan", icon: CalendarClock },
  { key: "foundation_feasibility", icon: Microscope },
  { key: "final_review", icon: FileCheck2 },
  { key: "rebuttal_baseline", icon: ScanSearch },
  { key: "autorebuttal", icon: MessagesSquare },
  { key: "ac_summary", icon: PenLine },
  { key: "discovery_baseline", icon: BookOpen },
  { key: "discovery_candidates", icon: GitBranch },
  { key: "discovery_evaluation", icon: Microscope },
  { key: "discovery", icon: GitBranch },
  { key: "reviews", icon: MessagesSquare },
  { key: "boundary", icon: ScanSearch },
  { key: "targets", icon: ListChecks },
  { key: "branch", icon: Rocket },
] as const

const PROPOSAL_STAGES: ProposalStage[] = [
  "formatting",
  "literature",
  "rationale",
  "objectives",
  "methods",
  "innovation_plan",
  "foundation_feasibility",
  "final_review",
]

const PROPOSAL_STAGE_FILES: Record<ProposalStage, string[]> = {
  formatting: [],
  literature: ["sections/02-literature.typ", "references.bib"],
  rationale: ["sections/01-rationale.typ", "sections/03-value.typ"],
  objectives: ["sections/04-objectives.typ"],
  methods: ["sections/05-methods.typ"],
  innovation_plan: ["sections/07-plan.typ"],
  foundation_feasibility: ["sections/06-feasibility.typ"],
  final_review: [],
}
const PROPOSAL_STAGE_PREREQUISITES: Record<ProposalStage, ProposalStage[]> = {
  formatting: [],
  literature: ["formatting"],
  rationale: ["literature"],
  objectives: ["rationale"],
  methods: ["objectives"],
  innovation_plan: ["methods"],
  foundation_feasibility: ["methods"],
  final_review: ["innovation_plan", "foundation_feasibility"],
}
const DISCOVERY_STAGE_PREREQUISITES: Record<DiscoveryStage, DiscoveryStage[]> =
  {
    discovery_baseline: [],
    discovery_candidates: ["discovery_baseline"],
    discovery_evaluation: ["discovery_candidates"],
    discovery: ["discovery_evaluation"],
  }
function isProposalStage(value: PaperTool): value is ProposalStage {
  return PROPOSAL_STAGES.includes(value as ProposalStage)
}

function isGeneratedProposalPath(
  path: string,
  entryPath: string | null | undefined,
) {
  return (
    path === entryPath ||
    Object.values(PROPOSAL_STAGE_FILES).some((paths) => paths.includes(path))
  )
}

function PaperWorkflowStepper({
  stages,
  activeStage,
  completedStages,
  stageStates,
  onSelect,
}: {
  stages: PaperTool[]
  activeStage: PaperTool
  completedStages: Set<PaperTool>
  stageStates: Partial<Record<PaperTool, ProposalStageState>>
  onSelect: (stage: PaperTool) => void
}) {
  const { t } = useTranslation()
  return (
    <WorkflowStepper
      label={t("paper.workflow.statusTitle")}
      previousLabel={t("paper.workflow.previousStage")}
      nextLabel={t("paper.workflow.nextStage")}
      value={activeStage}
      onValueChange={onSelect}
      steps={stages.map((key) => {
        const state = stageStates[key]
        const status =
          state?.status === "needs_revision"
            ? "revision"
            : state?.status === "stale"
              ? "stale"
              : completedStages.has(key)
                ? "complete"
                : "pending"
        const statusLabel = t(
          `paper.workflow.${status === "revision" ? "needsRevision" : status === "complete" ? "ready" : status === "stale" ? "stale" : "notStarted"}`,
        )
        return {
          id: key,
          label: t(`paper.workflow.stage.${key}`),
          shortLabel: t(`paper.workflow.stageNav.${key}`, {
            defaultValue: t(`paper.workflow.stage.${key}`),
          }),
          description: t(`paper.workflow.stage.${key}Hint`),
          status,
          statusLabel: state?.iteration
            ? `${statusLabel} · ${t("paper.workflow.iteration", { count: state.iteration })}`
            : statusLabel,
        }
      })}
    />
  )
}

const PAPER_MARKDOWN_THEME =
  "dark:prose-invert prose-headings:text-foreground prose-p:text-foreground/90 prose-strong:text-foreground prose-li:text-foreground/90 prose-a:text-primary prose-blockquote:border-border prose-blockquote:text-muted-foreground prose-code:text-primary prose-pre:border prose-pre:border-border/50 prose-pre:bg-code-block-bg prose-pre:text-foreground prose-th:text-foreground prose-td:text-foreground prose-hr:border-border/50"

function providerModels(provider: ProviderResponse | undefined) {
  return (provider?.model ?? "")
    .split(";")
    .map((value) => value.trim())
    .filter(Boolean)
}

function errorMessage(error: unknown, fallback: string) {
  const candidate = error as { body?: { detail?: string }; message?: string }
  return candidate.body?.detail || candidate.message || fallback
}

function ModelPicker({ value, onChange, disabled }: PaperModelPickerProps) {
  const { t } = useTranslation()
  const providersQuery = useProviders()
  const providers = (providersQuery.data?.items ?? []).filter((provider) =>
    CLAUDE_RUNTIME_PROVIDER_TYPES.has(provider.type),
  )
  const provider = providers.find((item) => item.id === value.providerId)
  const models = providerModels(provider)
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <Select
          value={value.providerId}
          disabled={
            disabled || providersQuery.isLoading || providers.length === 0
          }
          onValueChange={(providerId) => {
            const available = providerModels(
              providers.find((item) => item.id === providerId),
            )
            onChange({
              providerId,
              modelName: available.length === 1 ? available[0] : "",
            })
          }}
        >
          <SelectTrigger
            className="min-w-0"
            aria-label={t("paper.model.provider")}
          >
            <SelectValue
              placeholder={
                providersQuery.isLoading
                  ? t("paper.model.loadingProviders")
                  : providers.length === 0
                    ? t("paper.model.noProviders")
                    : t("paper.model.provider")
              }
            />
          </SelectTrigger>
          {providers.length > 0 && (
            <SelectContent>
              {providers.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          )}
        </Select>
        <Select
          value={value.modelName}
          disabled={disabled || !provider || models.length === 0}
          onValueChange={(modelName) => onChange({ ...value, modelName })}
        >
          <SelectTrigger
            className="min-w-0"
            aria-label={t("paper.model.model")}
          >
            <SelectValue
              placeholder={
                !provider
                  ? t("paper.model.selectProviderFirst")
                  : models.length === 0
                    ? t("paper.model.noModels")
                    : t("paper.model.model")
              }
            />
          </SelectTrigger>
          {models.length > 0 && (
            <SelectContent>
              {models.map((model) => (
                <SelectItem key={model} value={model}>
                  {model}
                </SelectItem>
              ))}
            </SelectContent>
          )}
        </Select>
      </div>
      {providersQuery.isError ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs text-destructive">
          {t("paper.model.providersLoadFailed")}
        </p>
      ) : !providersQuery.isLoading && providers.length === 0 ? (
        <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300">
          {t("paper.model.noProvidersHint")}
        </p>
      ) : provider && models.length === 0 ? (
        <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300">
          {t("paper.model.noModelsHint")}
        </p>
      ) : null}
    </div>
  )
}

function PaperProjectsEmptyState({
  filtered,
  mode,
  onClear,
  onCreate,
}: {
  filtered: boolean
  mode: ResearchWorkspaceMode
  onClear: () => void
  onCreate: () => void
}) {
  const { t } = useTranslation()
  const ModeIcon = RESEARCH_WORKSPACE_MODE_ICONS[mode]

  if (filtered) {
    return (
      <section className="grid min-h-72 place-items-center rounded-2xl border border-dashed bg-muted/15 px-6 text-center">
        <div className="max-w-md">
          <span className="mx-auto grid size-12 place-items-center rounded-full border bg-background text-muted-foreground shadow-sm">
            <Search className="size-5" />
          </span>
          <h2 className="mt-4 text-base font-semibold">
            {t("paper.workspace.noResultsTitle")}
          </h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            {t("paper.workspace.noResultsDescription")}
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Button size="sm" variant="outline" onClick={onClear}>
              <X className="size-3.5" />
              {t("paper.workspace.clearSearch")}
            </Button>
            <Button size="sm" onClick={onCreate}>
              <Plus className="size-3.5" />
              {t("paper.workspace.create")}
            </Button>
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className="relative isolate min-h-[28rem] overflow-hidden rounded-2xl border bg-card px-6 py-10 shadow-sm sm:px-10">
      <div
        className="pointer-events-none absolute inset-0 -z-10 opacity-30 [background-image:linear-gradient(to_right,var(--border)_1px,transparent_1px),linear-gradient(to_bottom,var(--border)_1px,transparent_1px)] [background-size:32px_32px] [mask-image:linear-gradient(to_bottom,black,transparent_82%)]"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -right-24 -top-24 -z-10 size-72 rounded-full bg-primary/10 blur-3xl"
        aria-hidden="true"
      />
      <div className="mx-auto flex max-w-4xl flex-col items-center text-center">
        <span className="inline-flex items-center gap-2 rounded-full border bg-background/85 px-3 py-1 text-[11px] font-medium text-muted-foreground shadow-sm backdrop-blur">
          <Sparkles className="size-3.5 text-primary" />
          {t(`paper.workspace.navigation.${mode}`)}
        </span>
        <span className="mt-6 grid size-16 place-items-center rounded-2xl border border-primary/20 bg-primary/10 text-primary shadow-lg shadow-primary/10">
          <ModeIcon className="size-8" />
        </span>
        <h2 className="mt-5 text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
          {t("paper.workspace.modeEmptyTitle", {
            mode: t(`paper.workspace.navigation.${mode}`),
          })}
        </h2>
        <p className="mt-3 max-w-2xl text-pretty text-sm leading-6 text-muted-foreground sm:text-base">
          {t(`paper.workspace.modeDescription.${mode}`)}
        </p>
        <Button className="mt-6" onClick={onCreate}>
          <Plus className="size-4" />
          {t("paper.workspace.emptyCreate")}
        </Button>
      </div>
    </section>
  )
}

function PaperProjectManager({
  mode,
  onOpen,
}: {
  mode: ResearchWorkspaceMode
  onOpen: (id: string, initialPrompt?: string) => void
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState("")
  const navigate = useNavigate()
  const [createOpen, setCreateOpen] = useState(false)
  const [createInstance, setCreateInstance] = useState(0)
  const startDesign = () => {
    if (mode === "algorithm") void navigate({ to: "/autodesign" })
    else setCreateOpen(true)
  }
  const workspacesQuery = usePaperWorkspaces(search)
  const workspaces = (workspacesQuery.data?.items ?? []).filter(
    (item) => item.mode === mode,
  )
  const deleteWorkspace = useDeletePaperWorkspace()
  const ModeIcon = RESEARCH_WORKSPACE_MODE_ICONS[mode]

  return (
    <>
      <section
        className="@container flex h-full min-h-0 flex-col"
        aria-labelledby="research-list-title"
      >
        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 pb-4">
          <div className="flex min-w-0 items-center gap-2 @md:gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-primary/20 bg-primary/10 text-primary shadow-sm @md:size-9">
              <ModeIcon className="size-5" />
            </span>
            <h2
              id="research-list-title"
              className="text-lg font-semibold tracking-tight @md:text-xl"
            >
              {t(`paper.workspace.navigation.${mode}`)}
            </h2>
          </div>
          <Button
            onClick={startDesign}
            aria-label={t("paper.workspace.create")}
            className="@max-md:gap-1 @max-md:has-[>svg]:px-2"
          >
            <Plus className="size-4" />
            <span className="hidden @md:inline">
              {t("paper.workspace.create")}
            </span>
            <span className="@md:hidden">{t("common.create")}</span>
          </Button>
          <p className="col-span-full text-pretty text-sm text-muted-foreground">
            {t(`paper.workspace.modeDescription.${mode}`)}
          </p>
        </div>
        <div className="relative mb-4 max-w-sm shrink-0">
          <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label={t("paper.workspace.search")}
            placeholder={t("paper.workspace.search")}
            className="pl-9"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          {mode !== "algorithm" && !search.trim() && (
            <ResearchDemoCard mode={mode} />
          )}
          {workspacesQuery.isLoading ? (
            <div className="grid min-h-64 place-items-center">
              <Loader2 className="size-6 animate-spin text-primary" />
            </div>
          ) : workspacesQuery.isError ? (
            <div className="grid min-h-64 place-items-center rounded-xl border border-dashed text-center">
              <div>
                <p className="text-sm text-muted-foreground">
                  {t("paper.workspace.loadFailed")}
                </p>
                <Button
                  className="mt-3"
                  size="sm"
                  variant="outline"
                  onClick={() => void workspacesQuery.refetch()}
                >
                  {t("common.retry")}
                </Button>
              </div>
            </div>
          ) : workspaces.length ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {workspaces.map((item) => (
                <article
                  key={item.id}
                  className="group relative flex min-h-48 flex-col overflow-hidden rounded-xl border bg-card p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-lg hover:shadow-primary/10"
                >
                  <div
                    className="pointer-events-none absolute -right-12 -top-12 size-32 rounded-full bg-primary/10 opacity-0 blur-2xl transition-opacity duration-500 group-hover:opacity-100"
                    aria-hidden="true"
                  />
                  <div className="flex items-start gap-3">
                    <span className="grid size-9 shrink-0 place-items-center rounded-md bg-primary/10 text-primary transition-transform duration-300 group-hover:rotate-3 group-hover:scale-110">
                      <Microscope className="size-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2
                        className="line-clamp-2 font-semibold"
                        title={item.title}
                      >
                        {item.title}
                      </h2>
                      <Badge
                        variant={
                          item.active_source_version_id
                            ? "secondary"
                            : "outline"
                        }
                        className="mt-2 text-[10px]"
                      >
                        {item.active_source_version_id
                          ? t("paper.workspace.hasSource")
                          : t("paper.workspace.noSource")}
                      </Badge>
                      <Badge
                        variant="outline"
                        className="ml-1 mt-2 text-[10px]"
                      >
                        {t(`paper.workspace.mode.${item.mode}`)}
                      </Badge>
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8 opacity-0 transition-opacity group-hover:opacity-100"
                      title={t("common.delete")}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (!window.confirm(t("paper.workspace.deleteConfirm")))
                          return
                        void deleteWorkspace.mutateAsync(item.id)
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                  <p className="mt-3 line-clamp-2 min-h-10 text-sm text-muted-foreground">
                    {item.description || t("paper.workspace.noDescription")}
                  </p>
                  <div className="mt-auto flex items-center justify-between gap-3 pt-4 text-xs text-muted-foreground">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Calendar className="size-3 shrink-0" />
                      <span className="truncate">
                        {formatDate(item.updated_time)}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-background px-3 py-1.5 font-medium transition-colors group-hover:border-primary group-hover:bg-primary group-hover:text-primary-foreground"
                      onClick={() => onOpen(item.id)}
                    >
                      {item.active_source_version_id
                        ? t("paper.workspace.open")
                        : t("paper.workspace.addSource")}
                      <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <PaperProjectsEmptyState
              filtered={Boolean(search.trim())}
              mode={mode}
              onClear={() => setSearch("")}
              onCreate={startDesign}
            />
          )}
        </div>
      </section>
      {mode !== "algorithm" && (
        <PaperProjectCreateDialog
          key={`${mode}:${createInstance}`}
          open={createOpen}
          onOpenChange={setCreateOpen}
          mode={mode}
          modelPicker={ModelPicker}
          onCreated={(id, initialPrompt) => {
            setCreateOpen(false)
            setCreateInstance((value) => value + 1)
            onOpen(id, initialPrompt)
          }}
        />
      )}
    </>
  )
}

function PaperSourceContextPanel({
  context,
  onSectionSelect,
}: {
  context: PaperSourceContext
  onSectionSelect?: (section: string) => void
}) {
  const { t } = useTranslation()

  return (
    <aside className="not-prose mx-5 mt-5 min-w-0 rounded-xl border border-sky-500/20 bg-sky-500/[0.045] p-4 dark:border-sky-400/25 dark:bg-sky-400/10">
      <p className="text-xs font-semibold uppercase tracking-[0.14em] text-sky-700 dark:text-sky-300">
        {t("paper.editor.sourceContext")}
      </p>
      <BoundaryRichText
        id={`paper-source-context-${context.path.replace(/[^a-zA-Z0-9_-]/g, "-")}`}
        content={context.role}
        className="mt-2 text-sm"
      />
      {context.sections.length > 0 && (
        <div className="mt-3 flex min-w-0 flex-wrap gap-2">
          {context.sections.map((section, index) => (
            <button
              key={`${section}-${index}`}
              type="button"
              disabled={!onSectionSelect}
              title={
                onSectionSelect
                  ? t("paper.editor.locateSection", { section })
                  : undefined
              }
              className="max-w-full rounded-md border bg-background/80 px-2.5 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 disabled:cursor-default disabled:opacity-80"
              onClick={() => onSectionSelect?.(section)}
            >
              <span className="mr-1.5 text-muted-foreground">
                {t("paper.editor.mappedSection")}
              </span>
              <span className="break-words [overflow-wrap:anywhere]">
                {section}
              </span>
            </button>
          ))}
        </div>
      )}
    </aside>
  )
}

function normalizeSectionLabel(value: string) {
  return value
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

function normalizeSourcePath(value: string) {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "")
}

function initialPaperFileContent(path: string) {
  const suffix = path.toLowerCase().slice(path.lastIndexOf("."))
  if (suffix === ".json") return "{}\n"
  if (suffix === ".typ") return "// New Typst document.\n"
  if ([".tex", ".bib", ".bst", ".cls", ".sty"].includes(suffix))
    return "% New research source file.\n"
  return "# New research document\n"
}

function paperSourceContexts(value: unknown): PaperSourceContext[] {
  if (!Array.isArray(value)) return []

  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return []

    const source = item as Record<string, unknown>
    const path = typeof source.path === "string" ? source.path.trim() : ""
    if (!path) return []

    return [
      {
        path,
        role: typeof source.role === "string" ? source.role.trim() : "",
        sections: stringList(source.sections),
      },
    ]
  })
}

function PaperSourceManager({
  workspaceId,
  manifest,
  sourceVersionId,
  sourceHash,
  selectedPath,
  sourceContent,
  sourceContext,
  sourceLoading,
  typstPreview = false,
  typstEntryPath,
  typstDownloadEnabled = false,
  editing,
  editable = true,
  sourceDraft,
  highlightStartLine,
  highlightEndLine,
  sidebarExpanded,
  saving,
  onSelect,
  onDelete,
  onCreateFile,
  onCreateFolder,
  onUpload,
  uploading,
  locked = false,
  onSidebarChange,
  onEdit,
  onCancelEdit,
  onDraftChange,
  onSave,
  showNavigator = true,
  canDeletePath,
}: {
  workspaceId: string
  manifest: string[]
  sourceVersionId: string
  sourceHash: string
  selectedPath: string | null
  sourceContent: string
  sourceContext: PaperSourceContext | null
  sourceLoading: boolean
  typstPreview?: boolean
  typstEntryPath?: string | null
  typstDownloadEnabled?: boolean
  editing: boolean
  editable?: boolean
  sourceDraft: string
  highlightStartLine?: number | null
  highlightEndLine?: number | null
  sidebarExpanded: boolean
  saving: boolean
  onSelect: (path: string) => void
  onDelete: (path: string) => void
  onCreateFile: (path: string) => Promise<void>
  onCreateFolder: (path: string) => Promise<void>
  onUpload: () => void
  uploading: boolean
  locked?: boolean
  onSidebarChange: (expanded: boolean) => void
  onEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (value: string) => void
  onSave: () => void
  showNavigator?: boolean
  canDeletePath?: (path: string, isDirectory: boolean) => boolean
}) {
  const { t } = useTranslation()
  const suffix = selectedPath?.toLowerCase() ?? ""
  const isMarkdown = suffix.endsWith(".md") || suffix.endsWith(".markdown")
  const isTypst = suffix.endsWith(".typ")
  const continuousEditing = Boolean(typstPreview && selectedPath && editable)
  const editorActive = editing || continuousEditing
  const sourceDirty = editorActive && sourceDraft !== sourceContent
  const previewRef = useRef<HTMLElement>(null)
  const resourceComponents = useProposalMarkdownComponents(
    workspaceId,
    sourceVersionId,
    sourceHash,
    selectedPath ?? "proposal.md",
  )
  const previewComponents = useMemo(
    () =>
      makeMarkdownComponents(
        `paper-source-${selectedPath?.replace(/[^a-zA-Z0-9_-]/g, "-") ?? "preview"}`,
      ),
    [selectedPath],
  )
  const sourcePreviewComponents = useMemo(
    () => ({ ...previewComponents, ...resourceComponents }),
    [previewComponents, resourceComponents],
  )
  const locateSection = (section: string) => {
    const targetLabel = normalizeSectionLabel(section)
    const heading = Array.from(
      previewRef.current?.querySelectorAll("h1, h2, h3, h4, h5, h6") ?? [],
    ).find((candidate) => {
      const candidateLabel = normalizeSectionLabel(candidate.textContent ?? "")
      return (
        candidateLabel === targetLabel ||
        candidateLabel.includes(targetLabel) ||
        targetLabel.includes(candidateLabel)
      )
    })
    heading?.scrollIntoView({ behavior: "smooth", block: "start" })
  }

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      {showNavigator && (
        <div
          className={cn(
            "shrink-0 overflow-hidden transition-[width] duration-200 ease-out",
            sidebarExpanded ? "w-60" : "w-11",
          )}
        >
          <SourceNavigator
            manifest={manifest}
            selectedPath={selectedPath}
            collapsed={!sidebarExpanded}
            onToggle={() => onSidebarChange(!sidebarExpanded)}
            canDeletePath={canDeletePath}
            onSelect={onSelect}
            onDelete={onDelete}
            onCreateFile={onCreateFile}
            onCreateFolder={onCreateFolder}
            onUpload={onUpload}
            uploading={uploading}
            locked={locked}
          />
        </div>
      )}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-12 shrink-0 items-center justify-end gap-2 border-b px-4">
          {!continuousEditing && selectedPath && !editing && (
            <Button
              size="sm"
              variant="ghost"
              disabled={locked || !editable}
              title={!editable ? t("paper.workflow.readOnlyStage") : undefined}
              onClick={onEdit}
            >
              <Pencil className="size-3.5" /> {t("paper.editor.edit")}
            </Button>
          )}
          {editing && !continuousEditing && (
            <Button size="sm" variant="ghost" onClick={onCancelEdit}>
              <X className="size-3.5" /> {t("common.cancel")}
            </Button>
          )}
          {editorActive && (
            <Button
              size="sm"
              disabled={!sourceDirty || !sourceDraft || saving || locked}
              onClick={onSave}
            >
              {saving ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Save className="size-3.5" />
              )}
              {t("common.save")}
            </Button>
          )}
        </div>

        {!selectedPath ? (
          <div className="grid min-h-0 flex-1 place-items-center p-8">
            <div className="max-w-md text-center text-sm text-muted-foreground">
              <FileText className="mx-auto mb-3 size-8 opacity-60" />
              {t("paper.editor.selectFile")}
            </div>
          </div>
        ) : isTypst && typstPreview ? (
          <ResizableGroup
            id="proposal-typst-editor-preview"
            orientation="horizontal"
            className="min-h-0 flex-1 overflow-hidden"
            // Widen the library's own resize target instead of overlaying an
            // extra hit area: a custom overlay advertises a drag band the
            // library does not act on, so grabbing there does nothing.
            resizeTargetMinimumSize={RESIZE_TARGET_MINIMUM_SIZE}
          >
            <ResizablePanel
              id="typst-editor"
              defaultSize="48%"
              minSize="320px"
              className="min-h-0 min-w-0 overflow-hidden"
            >
              {sourceLoading ? (
                <div className="grid h-full place-items-center">
                  <Loader2 className="size-5 animate-spin text-primary" />
                </div>
              ) : (
                <ArtifactCodeEditor
                  filePath={selectedPath}
                  value={editorActive ? sourceDraft : sourceContent}
                  readOnly={!editorActive || locked || !editable}
                  onChange={onDraftChange}
                  className="h-full min-h-0"
                />
              )}
            </ResizablePanel>
            <ResizableSeparator className="group relative w-px bg-border outline-none transition-colors hover:bg-primary focus-visible:bg-primary" />
            <ResizablePanel
              id="typst-preview"
              defaultSize="52%"
              minSize="360px"
              className="min-h-0 min-w-0 overflow-hidden"
            >
              <TypstLivePreview
                sourceVersionId={sourceVersionId}
                sourceHash={sourceHash}
                activePath={selectedPath}
                entryPath={typstEntryPath || selectedPath}
                source={editorActive ? sourceDraft : sourceContent}
                sourceLoading={sourceLoading}
                downloadName="research-proposal.pdf"
                downloadEnabled={typstDownloadEnabled}
              />
            </ResizablePanel>
          </ResizableGroup>
        ) : (
          <Tabs
            key={selectedPath}
            defaultValue={
              editing ? "source" : isMarkdown ? "preview" : "source"
            }
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="border-b px-4 py-1.5">
              <TabsList className="h-8">
                {isMarkdown && (
                  <TabsTrigger value="preview" className="text-xs">
                    {t("paper.editor.preview")}
                  </TabsTrigger>
                )}
                <TabsTrigger value="source" className="text-xs">
                  {t("paper.editor.source")}
                </TabsTrigger>
              </TabsList>
            </div>
            {isMarkdown && (
              <TabsContent
                value="preview"
                className="m-0 min-h-0 flex-1 overflow-hidden"
              >
                <ScrollArea className="h-full">
                  {sourceContext && (
                    <PaperSourceContextPanel
                      context={sourceContext}
                      onSectionSelect={locateSection}
                    />
                  )}
                  <article
                    ref={previewRef}
                    className={cn(
                      "prose prose-sm w-full max-w-none px-5 py-6",
                      PAPER_MARKDOWN_THEME,
                    )}
                  >
                    <ReactMarkdown
                      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                      rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                      components={sourcePreviewComponents}
                    >
                      {sourceContent}
                    </ReactMarkdown>
                  </article>
                </ScrollArea>
              </TabsContent>
            )}
            <TabsContent
              value="source"
              className="m-0 min-h-0 flex-1 overflow-hidden"
            >
              {editorActive ? (
                <ArtifactCodeEditor
                  filePath={selectedPath}
                  value={sourceDraft}
                  readOnly={locked || !editable}
                  onChange={onDraftChange}
                  className="h-full min-h-0"
                />
              ) : (
                <ScrollArea className="h-full">
                  {sourceLoading ? (
                    <div className="grid h-full place-items-center">
                      <Loader2 className="size-5 animate-spin text-primary" />
                    </div>
                  ) : (
                    <>
                      {sourceContext && (
                        <PaperSourceContextPanel context={sourceContext} />
                      )}
                      <pre className="min-h-full whitespace-pre-wrap break-words p-6 font-mono text-xs leading-6">
                        {sourceContent.split("\n").map((line, index) => {
                          const lineNumber = index + 1
                          const highlighted =
                            Boolean(highlightStartLine) &&
                            lineNumber >= (highlightStartLine ?? 0) &&
                            lineNumber <=
                              (highlightEndLine ?? highlightStartLine ?? 0)
                          return (
                            <span
                              key={`${lineNumber}-${line.slice(0, 24)}`}
                              className={cn(
                                "block min-h-6 rounded-sm px-2",
                                highlighted &&
                                  "-mx-2 border-l-2 border-amber-500 bg-amber-500/10 dark:border-amber-400 dark:bg-amber-400/10",
                              )}
                            >
                              {line || " "}
                            </span>
                          )
                        })}
                      </pre>
                    </>
                  )}
                </ScrollArea>
              )}
            </TabsContent>
          </Tabs>
        )}
      </section>
    </div>
  )
}

/** Id of the dock's source panel, which also keys its entry in the layout. */
const EDITOR_PANEL_ID = "paper-dock-editor"

/**
 * Grab band around a separator. The library default is only 10px for a mouse —
 * a few pixels either side of the hairline — which reads as "the handle does
 * not work" whenever the pointer lands slightly off it.
 */
const RESIZE_TARGET_MINIMUM_SIZE = { coarse: 28, fine: 16 }

function PaperDocumentDock({
  manifest,
  sourceVersionId,
  sourceHash,
  selectedPath,
  sourceContent,
  sourceContext,
  sourceLoading,
  sourceDraft,
  sourceDirty,
  sourceSaveError,
  sourceSaving,
  typstEntryPath,
  typstDownloadEnabled,
  typstPreview = true,
  editable,
  locked,
  highlightStartLine,
  highlightEndLine,
  workspaceKey,
  onSelect,
  onDelete,
  onCreateFile,
  onCreateFolder,
  onUpload,
  uploading,
  canDeletePath,
  onDraftChange,
  embedded = false,
  selectableSuffixes,
  expandEditorOnMount = false,
  hideNavigator = false,
}: {
  manifest: string[]
  sourceVersionId: string
  sourceHash: string
  selectedPath: string | null
  sourceContent: string
  sourceContext: PaperSourceContext | null
  sourceLoading: boolean
  sourceDraft: string
  sourceDirty: boolean
  sourceSaveError: boolean
  sourceSaving: boolean
  typstEntryPath: string | null
  typstDownloadEnabled: boolean
  typstPreview?: boolean
  editable: boolean
  locked: boolean
  highlightStartLine?: number | null
  highlightEndLine?: number | null
  /** Scopes the remembered panel state to one research workspace. */
  workspaceKey: string
  onSelect: (path: string) => void
  onDelete: (path: string) => void
  onCreateFile: (path: string) => Promise<void>
  onCreateFolder: (path: string) => Promise<void>
  onUpload: () => void
  uploading: boolean
  canDeletePath?: (path: string, isDirectory: boolean) => boolean
  onDraftChange: (value: string) => void
  selectableSuffixes?: readonly string[] | null
  embedded?: boolean
  expandEditorOnMount?: boolean
  hideNavigator?: boolean
}) {
  const { t } = useTranslation()
  const suffix = selectedPath?.toLowerCase() ?? ""
  const isMarkdown = suffix.endsWith(".md") || suffix.endsWith(".markdown")
  const isTypst = suffix.endsWith(".typ")
  const showTypstPreview = typstPreview && isTypst
  const resourceComponents = useProposalMarkdownComponents(
    workspaceKey,
    sourceVersionId,
    sourceHash,
    selectedPath ?? "proposal.md",
  )
  const previewComponents = useMemo(
    () =>
      makeMarkdownComponents(
        `paper-dock-${selectedPath?.replace(/[^a-zA-Z0-9_-]/g, "-") ?? "preview"}`,
      ),
    [selectedPath],
  )
  const sourcePreviewComponents = useMemo(
    () => ({ ...previewComponents, ...resourceComponents }),
    [previewComponents, resourceComponents],
  )

  // The editor starts collapsed and remembers what the reader did with it.
  // "Reading the preview" is the common case and "changing the source" is the
  // exception, so the editor should not claim half the panel by default — but a
  // reader who did open it should not have to reopen it on every visit.
  const editorPanelRef = usePanelRef()
  const [editorCollapsed, setEditorCollapsed] = usePersistentState(
    `paper:${workspaceKey}:editor-collapsed`,
    true,
  )
  const [editorHeight, setEditorHeight] = usePersistentState(
    `paper:${workspaceKey}:editor-height`,
    "38%",
  )
  // The file tree remembers its own state independently of the editor panel:
  // collapsing the editor should not also throw away the tree arrangement, and
  // a reader who keeps the tree open while the editor is shut should find it
  // that way on the next visit.
  const [filesCollapsed, setFilesCollapsed] = usePersistentState(
    `paper:${workspaceKey}:files-collapsed`,
    false,
  )

  // The panel's own collapse state is the source of truth once mounted — it can
  // also collapse from a drag, not only from the toggle — so mirror it out
  // rather than assuming the toggle is the only way in.
  const syncEditorCollapsed = useCallback(() => {
    const panel = editorPanelRef.current
    if (!panel) return
    setEditorCollapsed(panel.isCollapsed())
  }, [editorPanelRef, setEditorCollapsed])

  // The panel always lays out at `defaultSize`, so the mirror above can start
  // out disagreeing with it (the remembered value says "collapsed" while the
  // panel is open) and nothing would correct it until some resize event
  // happened to fire. Until then the separator stays disabled and the enlarged
  // drag target is not even rendered, so the reader's first drag does nothing.
  useEffect(() => {
    if (expandEditorOnMount) editorPanelRef.current?.expand()
    syncEditorCollapsed()
  }, [editorPanelRef, expandEditorOnMount, syncEditorCollapsed])

  // Remember the dragged height for an open editor only: a collapsed panel
  // reports its placeholder height, and storing that would reopen it as a
  // sliver. This runs after the layout settled rather than on every resize
  // event, because feeding the live drag position back into `defaultSize` makes
  // the library re-apply the default layout — the panel then stops following
  // the pointer and a drag only moves it a few pixels.
  const rememberEditorHeight = useCallback(
    (layout: Layout) => {
      if (editorPanelRef.current?.isCollapsed()) return
      // Rounded so a sub-pixel drag does not churn localStorage on every frame.
      const percent = `${Math.round((layout[EDITOR_PANEL_ID] ?? 0) * 10) / 10}%`
      setEditorHeight((current) => (current === percent ? current : percent))
    },
    [editorPanelRef, setEditorHeight],
  )

  return (
    <aside
      className={cn(
        "h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background",
        embedded ? "flex" : "hidden lg:flex",
        !embedded && "border-l",
      )}
    >
      <ResizableGroup
        id={`paper-dock-${workspaceKey}`}
        orientation="vertical"
        className="min-h-0 flex-1 overflow-hidden"
        onLayoutChanged={rememberEditorHeight}
        // Widen the library's own resize target instead of overlaying an extra
        // hit area: a custom overlay advertises a drag band the library does not
        // act on, so grabbing just outside the separator would do nothing.
        resizeTargetMinimumSize={RESIZE_TARGET_MINIMUM_SIZE}
      >
        <ResizablePanel
          id="paper-dock-preview"
          minSize="8rem"
          className="min-h-0 min-w-0 overflow-hidden"
        >
          <section className="flex h-full min-h-0 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 overflow-hidden bg-muted/10">
              {!selectedPath ? (
                <div className="grid h-full place-items-center p-6 text-center text-xs text-muted-foreground">
                  <div>
                    <FileText className="mx-auto mb-2 size-7 opacity-60" />
                    {t("paper.editor.selectFile")}
                  </div>
                </div>
              ) : sourceLoading && !showTypstPreview ? (
                <div className="grid h-full place-items-center">
                  <Loader2 className="size-5 animate-spin text-primary" />
                </div>
              ) : showTypstPreview ? (
                <TypstLivePreview
                  sourceVersionId={sourceVersionId}
                  sourceHash={sourceHash}
                  activePath={selectedPath}
                  entryPath={typstEntryPath || selectedPath}
                  source={sourceContent}
                  sourceLoading={sourceLoading}
                  downloadName="research-proposal.pdf"
                  downloadEnabled={typstDownloadEnabled}
                />
              ) : isMarkdown ? (
                <ScrollArea className="h-full bg-background">
                  {sourceContext && (
                    <PaperSourceContextPanel context={sourceContext} />
                  )}
                  <article
                    className={cn(
                      "prose prose-sm w-full max-w-none px-5 py-5",
                      PAPER_MARKDOWN_THEME,
                    )}
                  >
                    <ReactMarkdown
                      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
                      rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                      components={sourcePreviewComponents}
                    >
                      {sourceContent}
                    </ReactMarkdown>
                  </article>
                </ScrollArea>
              ) : (
                <ScrollArea className="h-full bg-background">
                  <pre className="min-h-full whitespace-pre-wrap break-words p-4 font-mono text-[11px] leading-5">
                    {sourceContent.split("\n").map((line, index) => {
                      const lineNumber = index + 1
                      const highlighted =
                        Boolean(highlightStartLine) &&
                        lineNumber >= (highlightStartLine ?? 0) &&
                        lineNumber <=
                          (highlightEndLine ?? highlightStartLine ?? 0)
                      return (
                        <span
                          key={`${lineNumber}-${line.slice(0, 24)}`}
                          className={cn(
                            "block rounded-sm px-1",
                            highlighted &&
                              "-mx-1 border-l-2 border-amber-500 bg-amber-500/10",
                          )}
                        >
                          {line || " "}
                        </span>
                      )
                    })}
                  </pre>
                </ScrollArea>
              )}
            </div>
          </section>
        </ResizablePanel>

        <ResizableSeparator
          // Only meaningful while the editor is open. While collapsed the header
          // below is the only affordance, and a drag target there would compete
          // with the toggle button sitting on top of it.
          className={cn(
            "group relative h-px bg-border outline-none transition-colors focus-visible:bg-primary",
            !editorCollapsed && "hover:bg-primary",
          )}
          disabled={editorCollapsed}
        >
          {!editorCollapsed && (
            <span className="absolute inset-x-0 -top-1.5 h-4 cursor-row-resize" />
          )}
        </ResizableSeparator>

        <ResizablePanel
          id={EDITOR_PANEL_ID}
          panelRef={editorPanelRef}
          collapsible
          collapsedSize="2.75rem"
          defaultSize={editorHeight}
          minSize="10rem"
          onResize={() => {
            syncEditorCollapsed()
          }}
          className="min-h-0 min-w-0 overflow-hidden"
        >
          <section className="flex h-full min-h-0 flex-col overflow-hidden border-t">
            <button
              type="button"
              onClick={() => {
                if (editorCollapsed) editorPanelRef.current?.expand()
                else editorPanelRef.current?.collapse()
              }}
              aria-expanded={!editorCollapsed}
              title={
                editorCollapsed
                  ? t("paper.editor.expandEditor")
                  : t("paper.editor.collapseEditor")
              }
              className="flex h-11 w-full shrink-0 items-center gap-2 border-b bg-muted/20 px-2.5 text-left transition-colors hover:bg-muted/40"
            >
              {editorCollapsed ? (
                <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                {t("paper.editor.sourceEditor")}
              </span>
              {editorCollapsed && (
                <span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">
                  {selectedPath
                    ? t("paper.editor.editorCollapsedHint")
                    : t("paper.editor.selectFile")}
                </span>
              )}
              {selectedPath && editable && !editorCollapsed && (
                <span
                  className={cn(
                    "ml-auto flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground",
                    sourceSaveError && "text-destructive",
                  )}
                >
                  {sourceSaving ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : sourceSaveError ? (
                    <WifiOff className="size-3" />
                  ) : sourceDirty ? (
                    <CalendarClock className="size-3" />
                  ) : (
                    <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
                  )}
                  {t(
                    sourceSaving
                      ? "paper.editor.autoSaving"
                      : sourceSaveError
                        ? "paper.editor.saveFailed"
                        : sourceDirty
                          ? "paper.editor.savePending"
                          : "paper.editor.savedState",
                  )}
                </span>
              )}
            </button>
            {/* Unmounted while collapsed: the panel is only a header tall, and
                keeping a hidden editor alive would hold a CodeMirror instance
                (and its document) for a panel nobody is looking at. It
                remounts with the draft intact, which lives in the parent. */}
            {!editorCollapsed && (
              <div className="flex min-h-0 flex-1 overflow-hidden">
                {/* The tree collapses to a rail rather than unmounting: the rail
                    carries the toggle that brings it back, and the width is
                    transitioned so the editor beside it slides rather than jumps.
                    No border here — SourceNavigator draws its own in both
                    states, and adding one would double it. */}
                {!hideNavigator && (
                  <div
                    className={cn(
                      "min-h-0 min-w-0 shrink-0 overflow-hidden transition-[width] duration-200 ease-out",
                      filesCollapsed ? "w-11" : "w-[12.5rem]",
                    )}
                  >
                    <SourceNavigator
                      manifest={manifest}
                      selectedPath={selectedPath}
                      collapsed={filesCollapsed}
                      onToggle={() => setFilesCollapsed((current) => !current)}
                      onSelect={onSelect}
                      onDelete={onDelete}
                      onCreateFile={onCreateFile}
                      onCreateFolder={onCreateFolder}
                      onUpload={onUpload}
                      uploading={uploading}
                      locked={locked}
                      canDeletePath={canDeletePath}
                      selectableSuffixes={selectableSuffixes}
                    />
                  </div>
                )}
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
                  <div className="min-h-0 flex-1 overflow-hidden">
                    {sourceLoading ? (
                      <div className="grid h-full place-items-center">
                        <Loader2 className="size-4 animate-spin text-primary" />
                      </div>
                    ) : selectedPath && editable ? (
                      <ArtifactCodeEditor
                        filePath={selectedPath}
                        value={sourceDraft}
                        readOnly={locked}
                        onChange={onDraftChange}
                        className="h-full min-h-0"
                      />
                    ) : (
                      <div className="grid h-full place-items-center px-4 text-center text-[11px] leading-5 text-muted-foreground">
                        {t("paper.editor.sourceUnavailable")}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
            {/* Nothing renders below the header while collapsed: the panel is
                exactly one header tall, so any hint placed here would be
                clipped rather than shown. The toggle's title carries it. */}
          </section>
        </ResizablePanel>
      </ResizableGroup>
    </aside>
  )
}

function BoundaryRichText({
  content,
  id,
  className,
}: {
  content: string
  id: string
  className?: string
}) {
  const components = useMemo(() => makeMarkdownComponents(id), [id])

  return (
    <div
      className={cn(
        "prose prose-sm min-w-0 max-w-none break-words text-[15px] leading-7 text-foreground [overflow-wrap:anywhere]",
        PAPER_MARKDOWN_THEME,
        "[&_p]:my-0 [&_ul]:my-2 [&_ol]:my-2 [&_li]:my-1",
        "[&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto",
        "[&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden",
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : []
}

function PaperWorkbenchHeader({ title }: { title: string }) {
  const { setHeaderCenter, setHeaderRight } = usePaperHeader()

  const center = useMemo(
    () => (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="min-w-0 cursor-help text-center">
            <h1 className="truncate text-sm font-semibold tracking-wide text-foreground">
              {title}
            </h1>
          </div>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          sideOffset={8}
          className="max-w-[min(32rem,80vw)] break-words"
        >
          {title}
        </TooltipContent>
      </Tooltip>
    ),
    [title],
  )

  useEffect(() => {
    setHeaderCenter(center)
    setHeaderRight(null)
    return () => {
      setHeaderCenter(null)
      setHeaderRight(null)
    }
  }, [center, setHeaderCenter, setHeaderRight])

  return null
}

export function PaperWorkbench({
  workspaceId,
  entryMode = "proposal",
}: {
  workspaceId: string
  entryMode?: ResearchWorkspaceMode
}) {
  const { t } = useTranslation()
  useHljsTheme()
  const [initialProjectRequest, setInitialProjectRequest] = useState<{
    workspaceId: string
    id: string
    prompt: string
  } | null>(null)
  useEffect(() => {
    const prompt = initialResearchProjectPrompts.get(workspaceId)
    if (!prompt) return
    setInitialProjectRequest({
      workspaceId,
      id: `project-start:${workspaceId}`,
      prompt,
    })
  }, [workspaceId])
  const initialRequest =
    initialProjectRequest?.workspaceId === workspaceId
      ? initialProjectRequest
      : null
  const [regionalQueue, setRegionalQueue] = useState<{
    workspaceId: string
    requests: PaperRegionAgentRequest[]
  }>({ workspaceId, requests: [] })
  const regionalRequests =
    regionalQueue.workspaceId === workspaceId ? regionalQueue.requests : []
  const regionalDispatching = useRef(new Set<string>())
  const requestRegionalAgent = useCallback(
    (request: PaperRegionAgentRequest) => {
      setRegionalQueue((state) => {
        const queue = state.workspaceId === workspaceId ? state.requests : []
        return {
          workspaceId,
          requests: queue.some((item) => item.id === request.id)
            ? queue
            : [...queue, request],
        }
      })
    },
    [workspaceId],
  )
  const acceptRegionalRequest = useCallback(
    async (id: string) => {
      const dispatchKey = `${workspaceId}:${id}`
      if (regionalDispatching.current.has(dispatchKey)) return
      regionalDispatching.current.add(dispatchKey)
      try {
        const collection =
          regionalRequests.find((request) => request.id === id)?.kind ===
          "annotation_batch"
            ? "annotation-batches"
            : "region-requests"
        const response = await authFetch(
          `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${workspaceId}/${collection}/${encodeURIComponent(id)}/dispatch`,
          { method: "POST" },
        )
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        setRegionalQueue((state) =>
          state.workspaceId === workspaceId
            ? {
                ...state,
                requests: state.requests.filter((item) => item.id !== id),
              }
            : state,
        )
      } catch {
        regionalDispatching.current.delete(dispatchKey)
      }
    },
    [workspaceId, regionalRequests],
  )
  const providerItems = useProviders().data?.items
  const runtimeProviderIds = useMemo(
    () =>
      new Set(
        (providerItems ?? [])
          .filter((provider) =>
            CLAUDE_RUNTIME_PROVIDER_TYPES.has(provider.type),
          )
          .map((provider) => provider.id),
      ),
    [providerItems],
  )
  const navigate = useNavigate()
  const activeId = workspaceId
  const [activeStage, setActiveStage] = usePersistentState<PaperTool>(
    `paper:${workspaceId}:tool`,
    "formatting",
  )
  const [algorithmTab, setAlgorithmTab] = useState("algorithms")
  const [selectedPath, setSelectedPath] = usePersistentState<string | null>(
    `paper:${workspaceId}:selected-path`,
    null,
  )
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadPurpose, setUploadPurpose] =
    useState<PaperSourcePurpose>("source")
  const [algorithmIntakeOpen, setAlgorithmIntakeOpen] = usePersistentState(
    `paper:${workspaceId}:algorithm-intake-open`,
    false,
  )
  const [settingsWorkspaceId, setSettingsWorkspaceId] = useState<string | null>(
    null,
  )
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const openSourceUpload = () => {
    setUploadPurpose("source")
    setPendingFiles([])
    setUploadOpen(true)
  }
  const openProjectContextUpload = () => {
    setUploadPurpose("project_context")
    setPendingFiles([])
    setUploadOpen(true)
  }
  const [editingSource, setEditingSource] = useState(false)
  const [sourceDraft, setSourceDraft] = useState("")
  const currentSourceDraft = useRef(sourceDraft)
  currentSourceDraft.current = sourceDraft
  const [sourceAutoSaveError, setSourceAutoSaveError] = useState<string | null>(
    null,
  )
  const sourceServerSnapshot = useRef<{
    path: string
    content: string
  } | null>(null)
  const submittedSourceDraft = useRef<{
    path: string
    content: string
  } | null>(null)

  const workspaceQuery = usePaperWorkspace(activeId)
  const workspace = workspaceQuery.data
  const proposalMode = workspace?.mode === "proposal"
  const [proposalRequest, setProposalRequest] = useState<
    (PaperAgentRequest & { workspaceId: string }) | null
  >(null)
  const ownProposalRequest =
    proposalRequest?.workspaceId === workspaceId ? proposalRequest : null
  const [proposalReviewOpen, setProposalReviewOpen] = useState(false)
  const [reviewTab, setReviewTab] = useState<ReviewTab>("checklist")
  const [templateExpanded, setTemplateExpanded] = useState(false)
  const [templateSample, setTemplateSample] = useState<string | null>(null)
  const [templateDiscussion, setTemplateDiscussion] = useState(false)
  const [templateFeedback, setTemplateFeedback] = useState("")
  const [enteredProposal, setEnteredProposal] = useState<string | null>(null)
  const [proposalConversations, setProposalConversations] = useState<
    Record<string, PaperConversationState>
  >({})
  const conversation = proposalConversations[workspaceId]
  const receiveConversationState = useCallback(
    (incoming: PaperConversationState) => {
      setProposalConversations((previous) =>
        previous[workspaceId]?.sessionId === incoming.sessionId &&
        previous[workspaceId].hasMessages === incoming.hasMessages &&
        previous[workspaceId].isProcessing === incoming.isProcessing &&
        previous[workspaceId].editing === incoming.editing
          ? previous
          : { ...previous, [workspaceId]: incoming },
      )
    },
    [workspaceId],
  )
  const [showProposalIntake, setShowProposalIntake] = useState<string | null>(
    null,
  )
  const savedProposalEntry = useMemo(() => {
    try {
      return (
        window.localStorage.getItem(`autoproposal:entered:${workspaceId}`) ===
        "yes"
      )
    } catch {
      return false
    }
  }, [workspaceId])
  const enterProposal = () => {
    setEnteredProposal(workspaceId)
    setShowProposalIntake(null)
    try {
      window.localStorage.setItem(`autoproposal:entered:${workspaceId}`, "yes")
    } catch {
      /* Private browsing can disable storage. */
    }
  }
  const [proposalFile, setProposalFile] = useState<ProposalFileTarget | null>(
    null,
  )
  const [proposalHistoryOpen, setProposalHistoryOpen] = useState(false)
  const filesTriggerRef = useRef<HTMLButtonElement>(null)
  const fileOrigin = useRef<HTMLElement | null>(null)
  const templateSampleOrigin = useRef<HTMLElement | null>(null)
  const templateSampleHeading = useRef<HTMLHeadingElement>(null)
  const templateDraftHeading = useRef<HTMLHeadingElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Dialog state belongs to the selected workspace.
  useEffect(() => {
    setProposalFile(null)
    setProposalHistoryOpen(false)
    setProposalReviewOpen(false)
    setTemplateExpanded(false)
    setTemplateSample(null)
    setTemplateDiscussion(false)
    setTemplateFeedback("")
    fileOrigin.current = null
    templateSampleOrigin.current = null
  }, [workspaceId])
  const workflowStages = useMemo(
    () =>
      (workspace?.workflow_stages ?? []).filter((stage): stage is PaperTool =>
        PAPER_WORKFLOW_STEPS.some(({ key }) => key === stage),
      ),
    [workspace?.workflow_stages],
  )
  const autoWorkflow =
    workspace?.mode === "proposal" || workspace?.mode === "manuscript"
  const regionalSnapshot = usePaperRegions(
    autoWorkflow ? workspaceId : undefined,
  )
  useEffect(() => {
    if (!regionalSnapshot.data) return
    const recovered = queuedPaperRegionAgentRequests(regionalSnapshot.data)
    for (const request of recovered) requestRegionalAgent(request)
    const queued = new Set(recovered.map((request) => request.id))
    setRegionalQueue((state) =>
      state.workspaceId === workspaceId
        ? {
            ...state,
            requests: state.requests.filter((request) =>
              queued.has(request.id),
            ),
          }
        : state,
    )
  }, [regionalSnapshot.data, requestRegionalAgent, workspaceId])
  const activeSource = useMemo(
    () =>
      workspace?.active_source_version_id
        ? workspace.source_versions?.find(
            (item) => item.id === workspace.active_source_version_id,
          )
        : undefined,
    [workspace],
  )
  const manuscriptMode = workspace?.mode === "manuscript"
  const rebuttalScope =
    manuscriptMode && activeSource
      ? `${workspaceId}:${activeSource.id}`
      : undefined
  const [nodeRequest, setNodeRequest] = useState<{
    scope: string
    id: string
    key: number
  }>()
  const requestedNode =
    nodeRequest?.scope === rebuttalScope ? nodeRequest : undefined
  const [paperReader, setPaperReader] = useState<{
    scope: string
    path?: string
  } | null>(null)
  const [discussion, setDiscussion] = useState<{
    scope: string
    region: PaperRegion
    token: string
  } | null>(null)
  // Keep the draft when a mobile shelf closes, scoped to this manuscript version.
  const discussionCache = useMemo(
    () => ({
      scope: rebuttalScope,
      drafts: new Map<string, DiscussionDraft>(),
    }),
    [rebuttalScope],
  )
  const [annotationTarget, setAnnotationTarget] = useState<{
    scope: string
    region: PaperRegion
    key: number
  } | null>(null)
  const openSubmittedPaper = (path?: string) => {
    if (rebuttalScope) setPaperReader({ scope: rebuttalScope, path })
  }
  const discussionRef =
    discussion && discussion.scope === rebuttalScope ? discussion : null
  const proposalManifest = activeSource?.manifest ?? []
  const isProposalMaterial = (path: string) =>
    path.startsWith(`${PROJECT_CONTEXT_DIRECTORY}/`) ||
    path.startsWith("materials/")
  const proposalDocumentPaths = proposalMode
    ? proposalManifest.filter(
        (path) =>
          !isProposalMaterial(path) &&
          path !== LEGACY_PROPOSAL_WRITING_LOG_PATH,
      )
    : proposalManifest
  const proposalEntryPath = proposalDocumentEntryPath(
    proposalDocumentPaths,
    workspace?.proposal_entry_path,
  )
  const templates = useProposalTemplates({
    workspaceId,
    source: activeSource,
    enabled: proposalMode,
    legacy: proposalEntryPath.toLowerCase().endsWith(".typ"),
  })
  const isMarkdownProposal =
    workspace?.mode === "proposal" &&
    /\.(md|markdown)$/i.test(proposalEntryPath)
  const chapters = proposalChapters(
    activeSource?.manifest ?? [],
    proposalEntryPath,
    workspace?.proposal_chapters ?? [],
  )
  const draftedChapters = proposalDraftChapters(chapters)
  const hasProposalDraft = Boolean(
    activeSource &&
      (isMarkdownProposal
        ? draftedChapters.some(
            (chapter) =>
              chapter.id !== "S4" &&
              proposalDocumentPaths.includes(chapter.path),
          )
        : proposalDocumentPaths.includes(proposalEntryPath)),
  )
  const [agentActivity, setAgentActivity] = useState<{
    workspaceId: string
    progress: ResearchAgentProgress
  } | null>(null)
  const observedAgentProgress =
    agentActivity?.workspaceId === workspaceId ? agentActivity.progress : null
  const agentProgress =
    observedAgentProgress && conversation?.isProcessing !== undefined
      ? {
          ...observedAgentProgress,
          status: conversation.isProcessing
            ? ("running" as const)
            : observedAgentProgress.status === "running"
              ? ("idle" as const)
              : observedAgentProgress.status,
          currentTool: conversation.isProcessing
            ? observedAgentProgress.currentTool
            : null,
        }
      : observedAgentProgress
  const versionedProposalFile = (path: string) =>
    proposalMode && proposalManifest.includes(path) ? path : null
  const guidanceState = usePaperSourceFile(
    activeSource?.id ?? null,
    versionedProposalFile("proposal-state.json"),
    activeSource?.content_hash,
  )
  const guidanceLog = usePaperSourceFile(
    activeSource?.id ?? null,
    versionedProposalFile(PROPOSAL_WRITING_LOG_PATH),
    activeSource?.content_hash,
  )
  const guidanceLegacy = usePaperSourceFile(
    activeSource?.id ?? null,
    versionedProposalFile(LEGACY_PROPOSAL_WRITING_LOG_PATH),
    activeSource?.content_hash,
  )
  const guidancePreparing =
    guidanceState.isLoading || guidanceLog.isLoading || guidanceLegacy.isLoading
  const proposalHasStarted =
    savedProposalEntry ||
    enteredProposal === workspaceId ||
    conversation?.hasMessages === true ||
    conversation?.isProcessing === true ||
    hasProposalDraft ||
    Boolean(agentProgress?.workflowSteps?.length) ||
    Boolean(
      guidanceLegacy.data &&
        parseProposalWritingLog(guidanceLegacy.data.content).length,
    )
  const proposalGuidance = deriveProposalGuidance({
    stateText: guidanceState.data?.content,
    logText: guidanceLog.data?.content,
    chapters: workspace?.proposal_chapters ?? [],
    manifest: proposalManifest,
    hasStarted: proposalHasStarted,
  })
  const proposalIntake =
    proposalMode &&
    !ownProposalRequest &&
    !initialRequest &&
    conversation?.hasMessages === false &&
    conversation?.isProcessing !== true &&
    !initialResearchProjectPrompts.has(workspaceId) &&
    (showProposalIntake === workspaceId ||
      (!guidancePreparing && proposalGuidance.milestone === "new"))
  const proposalBusy = Boolean(
    ownProposalRequest ||
      initialRequest ||
      (conversation?.isProcessing ?? agentProgress?.status === "running"),
  )
  const proposalMaterials = proposalManifest.filter(
    (path) =>
      isProposalMaterial(path) && !path.endsWith(`/${PAPER_DIRECTORY_MARKER}`),
  )
  const sendProposalGuidance = (
    prompt: string,
    layoutSourceVersionId?: string,
  ) => {
    if (proposalBusy || !modelReady) return
    setProposalRequest((current) =>
      current?.workspaceId === workspaceId
        ? current
        : {
            workspaceId,
            id: `proposal-guide:${crypto.randomUUID()}`,
            prompt,
            layoutSourceVersionId,
          },
    )
    setShowProposalIntake(null)
  }
  const startGuidedProposal = ({
    kind,
    brief,
  }: {
    kind: ProposalStartKind
    brief: string
  }) => {
    sendProposalGuidance(
      `${t(`paper.proposalGuidance.prompts.start.${kind}`)}\n\n${brief}`,
    )
  }
  const receiveAgentProgress = useCallback(
    (progress: ResearchAgentProgress) => {
      setAgentActivity((previous) => ({
        workspaceId,
        progress: mergeResearchAgentProgress(
          previous?.workspaceId === workspaceId ? previous.progress : null,
          progress,
        ),
      }))
      const active = [
        ...(progress.workflowSteps?.length
          ? progress.workflowSteps
          : progress.agents),
      ]
        .reverse()
        .find(
          (agent) =>
            agent.status === "running" &&
            workflowStages.includes(agent.stage as PaperTool),
        )
      if (
        active &&
        workspace?.mode === "algorithm" &&
        workflowStages.includes(active.stage as PaperTool)
      )
        setActiveStage(active.stage as PaperTool)
    },
    [workspaceId, workflowStages, setActiveStage, workspace?.mode],
  )
  const nativeStage = workflowStages.includes(activeStage)
    ? activeStage
    : (workflowStages[0] ?? "formatting")
  const versionHistory =
    workspace && (autoWorkflow || proposalMode) ? (
      <PaperVersionHistory
        workspaceId={workspace.id}
        activeSource={activeSource}
        sourceVersions={workspace.source_versions ?? []}
        candidates={workspace.revision_candidates ?? []}
        onChanged={() => void workspaceQuery.refetch()}
        open={proposalHistoryOpen}
        onOpenChange={setProposalHistoryOpen}
        hideTrigger={proposalMode}
        onCloseAutoFocus={proposalMode ? restoreProposalFileFocus : undefined}
      />
    ) : null
  const sourceContexts = useMemo(
    () => paperSourceContexts(workspace?.boundary?.content.source_map),
    [workspace?.boundary?.content],
  )
  const selectedSourceContext = useMemo(() => {
    if (!selectedPath) return null

    const normalizedSelectedPath = normalizeSourcePath(selectedPath)
    return (
      sourceContexts.find(
        (source) => normalizeSourcePath(source.path) === normalizedSelectedPath,
      ) ?? null
    )
  }, [selectedPath, sourceContexts])
  const sourceFile = usePaperSourceFile(
    activeSource?.id ?? null,
    autoWorkflow ? null : selectedPath,
    activeSource?.content_hash,
  )
  const completedStages = useMemo(() => {
    const completed = new Set<PaperTool>()
    Object.entries(workspace?.proposal_stage_states ?? {}).forEach(
      ([stage, state]) => {
        if (
          workflowStages.includes(stage as PaperTool) &&
          state.status === "ready"
        )
          completed.add(stage as PaperTool)
      },
    )
    if ((workspace?.reviews?.length ?? 0) > 0) completed.add("reviews")
    if (workspace?.boundary?.status === "confirmed") completed.add("boundary")
    if ((workspace?.targets?.length ?? 0) > 0) completed.add("targets")
    if (
      workspace?.proposals?.some((proposal) => Boolean(proposal.task_id)) ||
      workspace?.revision_candidates?.some((candidate) =>
        Boolean(candidate.accepted_source_version_id),
      )
    )
      completed.add("branch")
    return completed
  }, [workspace, workflowStages])
  const nativeArtifactPaths = useMemo(() => {
    const stagePublished =
      completedStages.has(nativeStage) ||
      (isProposalStage(nativeStage) &&
        workspace?.proposal_stage_states?.[nativeStage]?.status ===
          "needs_revision")
    if (!activeSource || !stagePublished) return []
    if (!isProposalStage(nativeStage)) return []
    const candidates =
      nativeStage === "formatting" || nativeStage === "final_review"
        ? [proposalEntryPath]
        : PROPOSAL_STAGE_FILES[nativeStage]
    return candidates.filter((path) => activeSource.manifest.includes(path))
  }, [
    activeSource,
    completedStages,
    nativeStage,
    proposalEntryPath,
    workspace?.proposal_stage_states,
  ])
  const canDeleteProposalPath = (path: string, isDirectory: boolean) => {
    if (workspace?.mode !== "proposal") return true
    const generatedPaths = [
      proposalEntryPath,
      ...chapters.map((chapter) => chapter.path),
      ...Object.values(PROPOSAL_STAGE_FILES).flat(),
    ]
    return !generatedPaths.some(
      (generatedPath) =>
        isGeneratedProposalPath(generatedPath, proposalEntryPath) &&
        (generatedPath === path ||
          (isDirectory && generatedPath.startsWith(`${path}/`))),
    )
  }
  const proposalActiveStage = isProposalStage(activeStage) ? activeStage : null
  const discoveryActiveStage =
    activeStage in DISCOVERY_STAGE_PREREQUISITES
      ? (activeStage as DiscoveryStage)
      : null
  const selectedPathEditable = Boolean(
    !autoWorkflow &&
      selectedPath &&
      EDITABLE_SUFFIXES.some((suffix) =>
        selectedPath.toLowerCase().endsWith(suffix),
      ),
  )
  const sourceDirty =
    selectedPathEditable && sourceDraft !== (sourceFile.data?.content ?? "")
  const workflowPrerequisitesReady =
    (!proposalActiveStage ||
      PROPOSAL_STAGE_PREREQUISITES[proposalActiveStage].every(
        (stage) =>
          workspace?.proposal_stage_states?.[stage]?.status === "ready",
      )) &&
    (!discoveryActiveStage ||
      DISCOVERY_STAGE_PREREQUISITES[discoveryActiveStage].every(
        (stage) =>
          workspace?.proposal_stage_states?.[stage]?.status === "ready",
      ))
  const modelReady = Boolean(
    workspace?.analysis_provider_id &&
      workspace.analysis_model_name &&
      runtimeProviderIds.has(workspace.analysis_provider_id),
  )
  const uploadSource = useUploadPaperSource(activeId)
  const deletePath = useDeletePaperSourcePath(activeId)
  const updateSourceFile = useUpdatePaperSourceFile(activeId)
  const configurationLocked =
    proposalBusy || conversation?.isProcessing === true
  const settingsControls = useEmbeddedModelBinding(
    workspaceId,
    {
      provider_id: workspace?.analysis_provider_id ?? "",
      model_name: workspace?.analysis_model_name ?? "",
      context_window_tokens:
        workspace?.analysis_context_window_tokens ?? 128_000,
      max_output_tokens: workspace?.analysis_max_output_tokens ?? 16_384,
    },
    workspace?.conversation_preferences ?? {},
    { disabled: configurationLocked },
  )
  const openModelSettings = useCallback(() => {
    if (configurationLocked || settingsControls.modelUpdating) return
    setSettingsWorkspaceId(workspaceId)
  }, [configurationLocked, settingsControls.modelUpdating, workspaceId])
  const openPreferences = openModelSettings
  const sourceWorkspace = useRef(workspaceId)
  if (sourceWorkspace.current !== workspaceId) {
    sourceWorkspace.current = workspaceId
    sourceServerSnapshot.current = null
    submittedSourceDraft.current = null
  }
  const beforeProposalRender = async (): Promise<ProposalRenderRevision> => {
    const fresh = (await workspaceQuery.refetch({ throwOnError: true })).data
    if (sourceWorkspace.current !== workspaceId)
      throw new Error("Workspace changed")
    const source = fresh?.source_versions?.find(
      (item) => item.id === fresh.active_source_version_id,
    )
    if (
      !source ||
      source.id !== activeSource?.id ||
      source.content_hash !== activeSource.content_hash
    )
      throw Object.assign(
        new Error(t("paper.proposalDocument.sourceNotReady")),
        { status: 409, errorKind: "conflict" },
      )
    const entry = proposalDocumentEntryPath(
      source.manifest,
      fresh?.proposal_entry_path,
    )
    const ordered = proposalChapters(
      source.manifest,
      entry,
      fresh?.proposal_chapters ?? [],
    )
    return {
      sourceVersionId: source.id,
      sourceHash: source.content_hash,
      entryPaths: ordered.length
        ? ordered.map((chapter) => chapter.path)
        : [entry],
    }
  }
  const proposalRenderController = useProposalRender({
    workspaceId,
    enabled: proposalMode && proposalReviewOpen,
    revision: {
      sourceVersionId: activeSource?.id ?? "",
      sourceHash: activeSource?.content_hash ?? "",
      entryPaths: chapters.length
        ? chapters.map((chapter) => chapter.path)
        : [proposalEntryPath],
    },
    onBeforeRender: beforeProposalRender,
  })
  const finalizationPaths = JSON.stringify(
    chapters.length
      ? chapters.map((chapter) => chapter.path)
      : [proposalEntryPath],
  )
  const finalizationRevision = useMemo<ProposalRenderRevision>(
    () => ({
      sourceVersionId: activeSource?.id ?? "",
      sourceHash: activeSource?.content_hash ?? "",
      entryPaths: JSON.parse(finalizationPaths),
    }),
    [activeSource?.id, activeSource?.content_hash, finalizationPaths],
  )
  const finalStage =
    proposalGuidance.currentPhase === 6 ||
    proposalGuidance.milestone === "review"
  const finalization = useProposalFinalization({
    workspaceId,
    revision: finalizationRevision,
    enabled:
      proposalMode && isMarkdownProposal && (finalStage || proposalReviewOpen),
    busy: proposalBusy,
  })
  const proposalRender = {
    ...proposalRenderController,
    canExport:
      proposalRenderController.canExport &&
      (!finalStage || finalization.data?.confirmed === true),
  }
  const requestFinalization = (context?: ProposalFinalizationContext) => {
    if (!modelReady) {
      openModelSettings()
      return
    }
    const source = context ?? {
      ...finalizationRevision,
      reviewedPaths:
        finalization.data?.chapters
          .filter((chapter) => chapter.reviewed)
          .map((chapter) => chapter.path) ?? [],
      templateId: templates.resolved?.id,
      templateVersion: templates.resolved?.version,
      layoutLanguage: templates.resolved?.parameters?.layout_language,
    }
    if (!source.sourceVersionId || !source.sourceHash) return
    const prompt = t("paper.finalization.assistantPrompt", {
      sourceVersionId: source.sourceVersionId,
      reviewed: source.reviewedPaths.length,
      total: source.entryPaths.length,
      template:
        `${source.templateId ?? ""} ${source.templateVersion ?? ""}`.trim(),
      typography: t(
        `paper.finalization.typography.${source.layoutLanguage ?? "default"}`,
      ),
    })
    sendProposalGuidance(
      context?.layoutRequest
        ? [
            prompt,
            t("paper.finalization.adjustment.instruction"),
            context.layoutRequest,
          ].join("\n")
        : prompt,
      source.sourceVersionId,
    )
  }
  const requestFinalConfirmation = (build: ProposalFinalizationBuild) => {
    if (!modelReady) {
      openModelSettings()
      return
    }
    if (!build.sourceVersionId) return
    sendProposalGuidance(
      t("paper.finalization.confirmPrompt", {
        ...build,
        acknowledgeWarnings: String(build.acknowledgeWarnings),
      }),
      build.sourceVersionId,
    )
  }
  const downloadFinalPdf = async () => {
    const result = finalization.data?.result
    if (!finalization.data?.confirmed || !result?.pdf_url) return
    const response = await authFetch(
      `${import.meta.env.VITE_API_URL || ""}${result.pdf_url}`,
    )
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement("a")
    link.href = url
    link.download = "research-proposal.pdf"
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const nativeFinalStage =
    finalStage && isMarkdownProposal && workspace?.workflow_available
  const appliedTemplate =
    finalization.data?.resolved_template ?? templates.resolved ?? null
  const templateSelected =
    finalization.data?.template_selected ??
    Boolean(templates.selection || templates.legacy)
  const chapterReview = {
    chapters,
    reviewStatus: Object.fromEntries(
      finalization.data?.chapters.map((chapter) => [
        chapter.path,
        chapter.reviewed,
      ]) ?? [],
    ),
    reviewPending: finalization.review.isPending,
    onReviewChapter: async (path: string, reviewed: boolean) => {
      await finalization.review.mutateAsync({ path, reviewed })
    },
  }
  const pdfReview: PdfReviewProps = {
    revision: finalizationRevision,
    assistantPending: proposalBusy || guidancePreparing,
    pdf: {
      result: finalization.data?.result ?? proposalRender.result,
      pending: proposalRender.pending,
      canConfirm: Boolean(
        !finalization.isError &&
          finalization.data?.template_selected &&
          finalization.data.result?.pdf_url &&
          !finalization.data.confirmed &&
          finalization.data.chapters.length &&
          finalization.data.chapters.every((chapter) => chapter.reviewed),
      ),
      canExport: !finalization.isError && finalization.data?.confirmed === true,
    },
    onConfirmPdf: requestFinalConfirmation,
    onDownloadPdf: downloadFinalPdf,
  }
  const rememberProposalFileFocus = () => {
    const active = document.activeElement
    if (active instanceof HTMLElement) fileOrigin.current = active
  }
  function restoreProposalFileFocus() {
    const element = fileOrigin.current
    if (
      element?.isConnected &&
      element !== document.body &&
      element.getClientRects().length > 0 &&
      !element.closest('[inert], [role="dialog"][data-state="closed"]')
    )
      element.focus()
    else filesTriggerRef.current?.focus()
  }
  const openProposalFile = (path: string, remember = true) => {
    if (
      path === PROPOSAL_WRITING_LOG_PATH ||
      !activeSource?.manifest.includes(path)
    )
      return false
    if (remember && proposalFile?.workspaceId === workspaceId) return false
    if (remember) rememberProposalFileFocus()
    setProposalFile({
      workspaceId,
      path,
      versionId: activeSource.id,
      hash: activeSource.content_hash,
    })
    return true
  }
  const openTemplateChooser = (remember = true) => {
    if (remember) rememberProposalFileFocus()
    setReviewTab("templates")
    setProposalReviewOpen(true)
  }
  const applyProposalTemplate = async (
    templateId: string,
    parameters: ProposalTemplateParameters,
    preview: boolean,
    options?: { upgradeCompatibilityStyle?: boolean },
  ) => {
    if (proposalFile?.workspaceId === workspaceId)
      throw new Error(t("paper.templates.closeEditor"))
    const applied = await templates.apply.mutateAsync({
      templateId,
      parameters,
      upgradeCompatibilityStyle: options?.upgradeCompatibilityStyle ?? false,
    })
    if (sourceWorkspace.current !== workspaceId)
      throw new Error("Workspace changed")
    const source = applied.source_version
    const entry = proposalDocumentEntryPath(
      source.manifest,
      workspace?.proposal_entry_path,
    )
    const ordered = proposalChapters(
      source.manifest,
      entry,
      workspace?.proposal_chapters ?? [],
    )
    const revision: ProposalRenderRevision = {
      sourceVersionId: source.id,
      sourceHash: source.content_hash,
      entryPaths: ordered.length
        ? ordered.map((chapter) => chapter.path)
        : [entry],
    }
    if (preview) await proposalRender.confirm(revision)
    return revision
  }
  const templateDraftProps = {
    render: proposalRender,
    templates,
    canRender: hasProposalDraft,
    onChoose: () => openTemplateChooser(),
    onReview: () => {
      rememberProposalFileFocus()
      setTemplateExpanded(false)
      setReviewTab("checklist")
      setProposalReviewOpen(true)
    },
    onEnlarge: () => {
      rememberProposalFileFocus()
      setTemplateExpanded(true)
    },
    onDiscuss: () => {
      rememberProposalFileFocus()
      setTemplateDiscussion(true)
    },
    onEditStyle: (path: string) => {
      openProposalFile(path)
    },
  }
  const manuscriptActivity =
    manuscriptMode &&
    (agentProgress?.status === "running" || agentProgress?.status === "waiting")
      ? agentProgress.workflowSteps?.reduce<string | undefined>(
          (current, step) =>
            step.stage !== "coordinator" &&
            isResearchStepActive(step) &&
            step.title.trim()
              ? step.title
              : current,
          undefined,
        )
      : undefined
  const progressPanel = (visit: (step: RebuttalStep) => void) => (
    <ResearchAgentProgressPanel
      stages={workflowStages}
      stageStates={workspace?.proposal_stage_states ?? {}}
      progress={agentProgress}
      onOpenStage={(stage) => {
        visit(
          stage === "ac_summary"
            ? "summary"
            : stage === "rebuttal_baseline"
              ? "reports"
              : "replies",
        )
      }}
    />
  )

  useEffect(() => {
    if (
      workspace?.workflow_available &&
      workflowStages.length > 0 &&
      !workflowStages.includes(activeStage)
    ) {
      setActiveStage(workflowStages[0])
    }
  }, [
    activeStage,
    setActiveStage,
    workflowStages,
    workspace?.workflow_available,
  ])

  useEffect(() => {
    if (autoWorkflow) return
    if (!activeSource) {
      setSelectedPath(null)
      return
    }
    if (!selectedPath || !activeSource.manifest.includes(selectedPath)) {
      setSelectedPath(
        activeSource.manifest.find((path) =>
          EDITABLE_SUFFIXES.some((suffix) =>
            path.toLowerCase().endsWith(suffix),
          ),
        ) ?? null,
      )
    }
  }, [activeSource, autoWorkflow, selectedPath, setSelectedPath])

  useEffect(() => {
    if (!selectedPath || !sourceFile.data) return
    const incoming = sourceFile.data.content
    const previous = sourceServerSnapshot.current
    const submitted = submittedSourceDraft.current
    const concurrentEdit =
      previous?.path === selectedPath &&
      incoming !== previous.content &&
      currentSourceDraft.current !== previous.content &&
      submitted?.content !== incoming

    setSourceDraft((current) => {
      if (previous?.path !== selectedPath) return incoming
      if (submitted?.path === selectedPath && submitted.content === incoming) {
        return current === previous.content ? incoming : current
      }
      return current === previous.content ? incoming : current
    })
    sourceServerSnapshot.current = { path: selectedPath, content: incoming }
    if (submitted?.path === selectedPath && submitted.content === incoming) {
      submittedSourceDraft.current = null
    }
    setSourceAutoSaveError(concurrentEdit ? currentSourceDraft.current : null)
    if (concurrentEdit) toast.error(t("paper.regions.conflict"))
    if (workspace?.mode !== "proposal") setEditingSource(false)
  }, [selectedPath, sourceFile.data, t, workspace?.mode])

  useEffect(() => {
    if (
      !workspace ||
      proposalMode ||
      !activeSource ||
      !selectedPath ||
      !sourceFile.data ||
      !selectedPathEditable ||
      !sourceDirty ||
      updateSourceFile.isPending ||
      sourceAutoSaveError === sourceDraft
    )
      return

    const timer = window.setTimeout(() => {
      const submitted = { path: selectedPath, content: sourceDraft }
      submittedSourceDraft.current = submitted
      updateSourceFile.mutate(
        {
          sourceVersionId: activeSource.id,
          body: {
            path: selectedPath,
            content: sourceDraft,
          },
        },
        {
          onError: (error) => {
            submittedSourceDraft.current = null
            setSourceAutoSaveError(submitted.content)
            toast.error(errorMessage(error, t("paper.editor.saveFailed")))
          },
        },
      )
    }, 1_000)

    return () => window.clearTimeout(timer)
  }, [
    activeSource,
    selectedPath,
    selectedPathEditable,
    sourceAutoSaveError,
    sourceDraft,
    sourceDirty,
    sourceFile.data,
    t,
    updateSourceFile,
    proposalMode,
    workspace,
  ])

  const removeSourcePath = async (path: string) => {
    if (!window.confirm(t("paper.source.deleteConfirm", { path }))) return
    try {
      await deletePath.mutateAsync({
        sourceVersionId: activeSource!.id,
        path,
        workflowStage:
          workspace?.mode === "proposal" && proposalActiveStage
            ? proposalActiveStage
            : undefined,
      })
      if (selectedPath === path || selectedPath?.startsWith(`${path}/`)) {
        setSelectedPath(null)
      }
      toast.success(t("paper.source.deleted"))
    } catch (error) {
      toast.error(errorMessage(error, t("paper.source.deleteFailed")))
    }
  }

  const createSourceFile = async (path: string) => {
    const filename = path.split("/").pop() || "section.typ"
    await uploadSource.mutateAsync({
      files: [
        {
          file: new File([initialPaperFileContent(path)], filename, {
            type: "text/plain",
          }),
          relativePath: path,
        },
      ],
    })
    if (!proposalMode) setSelectedPath(path)
  }

  const createSourceFolder = async (path: string) => {
    await uploadSource.mutateAsync({
      files: [
        {
          file: new File(["managed directory\n"], PAPER_DIRECTORY_MARKER, {
            type: "text/plain",
          }),
          relativePath: `${path}/${PAPER_DIRECTORY_MARKER}`,
        },
      ],
    })
  }

  const saveSourceDraft = async () => {
    if (!workspace || !activeSource || !selectedPath) return
    await updateSourceFile.mutateAsync({
      sourceVersionId: activeSource.id,
      body: {
        path: selectedPath,
        content: sourceDraft,
      },
    })
    setEditingSource(false)
    toast.success(t("paper.editor.saved"))
  }

  if (!workspace) {
    if (workspaceQuery.isError) {
      return (
        <div className="grid h-full min-h-0 place-items-center p-6">
          <div className="max-w-md text-center">
            <p className="text-sm text-muted-foreground">
              {t("paper.workspace.detailLoadFailed")}
            </p>
            <div className="mt-4 flex justify-center gap-2">
              <Button
                variant="outline"
                onClick={() =>
                  void navigate({
                    to: "/papers",
                    search: { mode: entryMode, workspaceId: undefined },
                  })
                }
              >
                {t("paper.workspace.back")}
              </Button>
              <Button onClick={() => void workspaceQuery.refetch()}>
                {t("common.retry")}
              </Button>
            </div>
          </div>
        </div>
      )
    }
    return (
      <div className="grid h-full min-h-0 place-items-center">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    )
  }

  const canAskRebuttal = (
    dismiss: (after?: () => void) => void = (after) => after?.(),
  ) => {
    if (conversation?.editing) {
      toast.info(t("paper.rebuttalPane.continueDraft"))
      return false
    }
    if (!modelReady) {
      dismiss(openModelSettings)
      return false
    }
    if (proposalBusy || regionalRequests.length) {
      toast.info(t("paper.rebuttalPane.busy"))
      return false
    }
    return true
  }

  const askRebuttal = (
    prompt: string,
    dismiss: (after?: () => void) => void = (after) => after?.(),
  ) => {
    if (!canAskRebuttal(dismiss)) return false
    const id = `rebuttal-guide:${crypto.randomUUID()}`
    setProposalRequest((current) =>
      current?.workspaceId === workspaceId
        ? current
        : { workspaceId, id, prompt },
    )
    dismiss()
    return true
  }

  const renderWorkbench = () => {
    return (
      <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {workspace.mode === "algorithm" &&
        algorithmIntakeOpen &&
        !workspace.proposal_stage_states?.discovery_baseline ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[minmax(0,1fr)_minmax(22rem,0.8fr)]">
            <section className="flex min-h-0 min-w-0 flex-col border-r bg-muted/[0.07]">
              <PaperNativeRuntime
                workspaceId={workspace.id}
                stage="discovery_baseline"
                onConversationState={receiveConversationState}
                modelReady={modelReady}
                prerequisiteReady
                artifactPaths={[]}
                modelName={workspace.analysis_model_name}
                modelProviderId={workspace.analysis_provider_id}
                contextWindowTokens={workspace.analysis_context_window_tokens}
                maxOutputTokens={workspace.analysis_max_output_tokens}
                conversationPreferences={
                  workspace.conversation_preferences ?? {}
                }
                onConfigureModel={openModelSettings}
                onConfigurePreferences={openPreferences}
                onOpenArtifact={() => {}}
                arxivIntake={!activeSource}
                profileKey={[
                  workspace.analysis_provider_id,
                  workspace.analysis_model_name,
                  workspace.analysis_context_window_tokens,
                  workspace.analysis_max_output_tokens,
                  JSON.stringify(workspace.conversation_preferences ?? {}),
                ].join(":")}
              />
            </section>
            <aside className="flex min-h-0 min-w-0 flex-col justify-center overflow-y-auto bg-card/30 px-6 py-8 sm:px-10">
              <div className="mx-auto max-w-lg">
                <span className="font-serif text-sm text-primary">
                  01 / AutoDesign
                </span>
                <h2 className="mt-3 font-serif text-2xl font-semibold tracking-tight">
                  {t(
                    activeSource
                      ? "paper.source.arxivImportedTitle"
                      : "paper.source.arxivPendingTitle",
                  )}
                </h2>
                <p className="mt-3 text-sm leading-7 text-muted-foreground">
                  {t(
                    activeSource
                      ? "paper.source.arxivImportedDescription"
                      : "paper.source.arxivPendingDescription",
                  )}
                </p>
                {!activeSource && (
                  <div className="mt-6 border-t pt-5">
                    <p className="text-sm font-medium">
                      {t("paper.source.arxivManualTitle")}
                    </p>
                    <Button
                      className="mt-3"
                      variant="outline"
                      onClick={openSourceUpload}
                    >
                      <Upload data-icon="inline-start" />
                      {t("paper.source.upload")}
                    </Button>
                  </div>
                )}
              </div>
            </aside>
          </div>
        ) : !activeSource && !proposalMode ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-8 sm:px-6 sm:py-12">
            <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center">
              <div className="mb-5">
                <h2 className="font-serif text-2xl font-semibold tracking-tight sm:text-3xl">
                  {t("paper.source.prepareTitle")}
                </h2>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">
                  {t(
                    workspace.mode === "proposal"
                      ? "paper.source.prepareProposalDescription"
                      : workspace.mode === "algorithm"
                        ? "paper.source.prepareAlgorithmDescription"
                        : "paper.source.prepareDescription",
                  )}
                </p>
              </div>

              <div className="overflow-hidden border bg-card/70 shadow-sm">
                <section className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:p-5">
                  <span
                    aria-hidden="true"
                    className="grid size-10 shrink-0 place-items-center border border-primary/25 bg-primary/5 font-serif text-lg text-primary"
                  >
                    01
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-serif text-lg font-semibold">
                        {t("paper.source.modelStepTitle")}
                      </h3>
                      {modelReady && (
                        <span className="inline-flex min-w-0 items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                          <Check
                            aria-hidden="true"
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">
                            {t("paper.source.modelConfigured", {
                              model: workspace.analysis_model_name,
                            })}
                          </span>
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-sm leading-6 text-muted-foreground">
                      {t("paper.source.modelStepDescription")}
                    </p>
                  </div>
                  <Button
                    variant={modelReady ? "outline" : "default"}
                    className="w-full shrink-0 sm:w-auto"
                    disabled={
                      configurationLocked || settingsControls.modelUpdating
                    }
                    onClick={openModelSettings}
                  >
                    <Settings2 data-icon="inline-start" />
                    {t("paper.model.configure")}
                  </Button>
                </section>

                <section className="flex flex-col gap-4 border-t p-4 sm:flex-row sm:items-center sm:p-5">
                  <span
                    aria-hidden="true"
                    className="grid size-10 shrink-0 place-items-center border bg-muted/40 font-serif text-lg text-muted-foreground"
                  >
                    02
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3 className="font-serif text-lg font-semibold">
                      {t("paper.source.dropTitle")}
                    </h3>
                    <p className="mt-1 text-sm leading-6 text-muted-foreground">
                      {t(
                        workspace.mode === "algorithm"
                          ? "paper.source.algorithmDropDescription"
                          : "paper.source.dropDescription",
                      )}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    className="w-full shrink-0 sm:w-auto"
                    onClick={openSourceUpload}
                  >
                    <Upload data-icon="inline-start" />
                    {t("paper.source.upload")}
                  </Button>
                </section>
                {workspace.mode === "algorithm" && (
                  <section className="flex flex-col gap-4 border-t bg-primary/[0.03] p-4 sm:flex-row sm:items-center sm:p-5">
                    <span
                      aria-hidden="true"
                      className="grid size-10 shrink-0 place-items-center border border-primary/25 bg-primary/5 font-serif text-lg text-primary"
                    >
                      {t("paper.source.alternative")}
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3 className="font-serif text-lg font-semibold">
                        {t("paper.source.arxivTitle")}
                      </h3>
                      <p className="mt-1 text-sm leading-6 text-muted-foreground">
                        {t("paper.source.arxivDescription")}
                      </p>
                    </div>
                    <Button
                      className="w-full shrink-0 sm:w-auto"
                      disabled={!modelReady}
                      onClick={() => setAlgorithmIntakeOpen(true)}
                    >
                      <Search data-icon="inline-start" />
                      {t("paper.source.arxivSearch")}
                    </Button>
                  </section>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            className={cn(
              "grid min-h-0 flex-1 grid-cols-1 overflow-hidden",
              autoWorkflow
                ? "grid-rows-[minmax(0,1fr)]"
                : "lg:grid-cols-[minmax(0,1fr)_minmax(28rem,1fr)]",
            )}
          >
            <section className="relative flex h-full min-w-0 flex-col overflow-hidden bg-muted/[0.07]">
              {workspace.workflow_available && !autoWorkflow && (
                <PaperWorkflowStepper
                  stages={workflowStages}
                  activeStage={nativeStage}
                  completedStages={completedStages}
                  stageStates={workspace.proposal_stage_states ?? {}}
                  onSelect={setActiveStage}
                />
              )}
              {proposalIntake && workspace.workflow_available && (
                <div className="absolute inset-0 z-10 overflow-y-auto overscroll-contain bg-background">
                  <ProposalStartExperience
                    workspaceId={workspaceId}
                    modelReady={modelReady}
                    uploading={uploadSource.isPending}
                    materials={proposalMaterials}
                    onConfigureModel={openModelSettings}
                    onUploadReferences={() => {
                      rememberProposalFileFocus()
                      openProjectContextUpload()
                    }}
                    onUploadDraft={() => {
                      rememberProposalFileFocus()
                      openProjectContextUpload()
                    }}
                    onStart={startGuidedProposal}
                  />
                  <div className="mx-auto max-w-3xl px-4 pb-3 sm:px-5">
                    <Button size="sm" variant="ghost" onClick={enterProposal}>
                      {t("paper.proposalGuidance.actions.direct")}
                    </Button>
                  </div>
                </div>
              )}
              {workspace.workflow_available ? (
                <div
                  inert={proposalIntake}
                  className="flex min-h-0 flex-1 flex-col overflow-hidden"
                >
                  <PaperNativeRuntime
                    workspaceId={workspace.id}
                    autoWorkflow={autoWorkflow}
                    onAgentProgress={receiveAgentProgress}
                    onConversationState={receiveConversationState}
                    pendingRequest={
                      initialRequest ??
                      ownProposalRequest ??
                      regionalRequests[0] ??
                      null
                    }
                    onRequestAccepted={(id) => {
                      if (initialRequest?.id === id) {
                        initialResearchProjectPrompts.delete(workspace.id)
                        setInitialProjectRequest(null)
                        if (proposalMode) enterProposal()
                      } else if (ownProposalRequest?.id === id) {
                        setProposalRequest(null)
                        if (proposalMode) enterProposal()
                      } else void acceptRegionalRequest(id)
                    }}
                    onRequestCancelled={(id) => {
                      if (initialRequest?.id === id) {
                        initialResearchProjectPrompts.delete(workspace.id)
                        setInitialProjectRequest(null)
                        if (proposalMode) enterProposal()
                      } else if (ownProposalRequest?.id === id) {
                        setProposalRequest(null)
                        if (proposalMode) enterProposal()
                      } else {
                        setRegionalQueue((state) =>
                          state.workspaceId === workspaceId
                            ? {
                                ...state,
                                requests: state.requests.filter(
                                  (item) => item.id !== id,
                                ),
                              }
                            : state,
                        )
                        const batch =
                          regionalRequests.find((item) => item.id === id)
                            ?.kind === "annotation_batch"
                        const rejection = batch
                          ? PaperRegionsService.rejectAnnotationBatch({
                              workspaceId,
                              batchId: id,
                            })
                          : PaperRegionsService.rejectRequest({
                              workspaceId,
                              requestId: id,
                            })
                        void Promise.resolve(rejection)
                          .catch(() =>
                            toast.error(
                              t("paper.rebuttalPane.requestCancelled"),
                            ),
                          )
                          .finally(() => void regionalSnapshot.refetch())
                      }
                    }}
                    stage={nativeStage}
                    modelReady={modelReady}
                    prerequisiteReady={
                      autoWorkflow || workflowPrerequisitesReady
                    }
                    artifactPaths={
                      workspace.mode === "proposal" ? [] : nativeArtifactPaths
                    }
                    stageState={workspace.proposal_stage_states?.[nativeStage]}
                    modelName={workspace.analysis_model_name}
                    modelProviderId={workspace.analysis_provider_id}
                    contextWindowTokens={
                      workspace.analysis_context_window_tokens
                    }
                    maxOutputTokens={workspace.analysis_max_output_tokens}
                    conversationPreferences={
                      workspace.conversation_preferences ?? {}
                    }
                    onConfigureModel={openModelSettings}
                    onConfigurePreferences={openPreferences}
                    composerAction={
                      proposalMode ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InputGroupButton
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="agent-reference-upload rounded-full"
                              aria-label={t(
                                "paper.proposalWorkspace.uploadReferences",
                              )}
                              onClick={(event) => {
                                event.currentTarget.focus()
                                rememberProposalFileFocus()
                                openProjectContextUpload()
                              }}
                            >
                              <Upload aria-hidden="true" />
                            </InputGroupButton>
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            {t("paper.proposalWorkspace.uploadReferences")}
                          </TooltipContent>
                        </Tooltip>
                      ) : undefined
                    }
                    conversationFirst={autoWorkflow}
                    onManuscriptChanged={
                      manuscriptMode
                        ? () => {
                            void workspaceQuery.refetch()
                            void regionalSnapshot.refetch()
                          }
                        : undefined
                    }
                    discussion={
                      discussionRef
                        ? {
                            token: discussionRef.token,
                            region: discussionRef.region,
                            current:
                              regionalSnapshot.data?.regions.some(
                                (item) =>
                                  item.id === discussionRef.region.id &&
                                  item.revision ===
                                    discussionRef.region.revision,
                              ) === true,
                          }
                        : undefined
                    }
                    onDiscussSelection={(region) => {
                      if (!rebuttalScope || region.kind !== "rebuttal_entry")
                        return
                      setNodeRequest({
                        scope: rebuttalScope,
                        id: `entry:${region.id.slice("rebuttal:".length, -":response".length)}`,
                        key: performance.now(),
                      })
                      setAnnotationTarget((old) => ({
                        scope: rebuttalScope,
                        region,
                        key: (old?.key ?? 0) + 1,
                      }))
                    }}
                    onRemoveDiscussion={(token) =>
                      setDiscussion((old) =>
                        old?.token === token ? null : old,
                      )
                    }
                    guidance={
                      workspace.mode === "proposal"
                        ? {
                            title: t(
                              hasProposalDraft
                                ? "paper.proposalStart.assistantTitle"
                                : "paper.proposalStart.title",
                            ),
                            description: t(
                              hasProposalDraft
                                ? "paper.proposalStart.continueDescription"
                                : "paper.proposalStart.description",
                            ),
                            examples: t(
                              hasProposalDraft
                                ? "paper.agentProgress.proposalExamples"
                                : "paper.proposalStart.examples",
                              { returnObjects: true },
                            ) as string[],
                          }
                        : undefined
                    }
                    onOpenArtifact={(path) => {
                      if (workspace.mode === "proposal") openProposalFile(path)
                      else if (manuscriptMode) openSubmittedPaper(path)
                      else setSelectedPath(path)
                    }}
                    profileKey={[
                      workspace.analysis_provider_id,
                      workspace.analysis_model_name,
                      workspace.analysis_context_window_tokens,
                      workspace.analysis_max_output_tokens,
                      workspace.mode === "proposal"
                        ? workspace.description
                        : "",
                      JSON.stringify(workspace.conversation_preferences ?? {}),
                    ].join(":")}
                  />
                </div>
              ) : (
                <div className="grid min-h-0 flex-1 place-items-center p-6 text-center">
                  <div className="max-w-sm rounded-xl border border-dashed bg-background p-8">
                    <Sparkles className="mx-auto size-8 text-primary" />
                    <h2 className="mt-3 text-sm font-semibold">
                      {t(`paper.workspace.mode.${workspace.mode}`)}
                    </h2>
                    <p className="mt-2 text-xs leading-5 text-muted-foreground">
                      {t("paper.workspace.workflowReserved")}
                    </p>
                  </div>
                </div>
              )}
            </section>
            {workspace.mode === "algorithm" && activeSource && (
              <aside className="hidden h-full min-h-0 min-w-0 flex-col overflow-hidden border-l bg-background lg:flex">
                <Tabs
                  value={algorithmTab}
                  onValueChange={setAlgorithmTab}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <div className="shrink-0 border-b px-3 py-2">
                    <TabsList className="grid w-full grid-cols-2">
                      <TabsTrigger value="algorithms">
                        {t("paper.discovery.tabs.algorithms")}
                      </TabsTrigger>
                      <TabsTrigger value="source">
                        {t("paper.discovery.tabs.source")}
                      </TabsTrigger>
                    </TabsList>
                  </div>
                  <TabsContent
                    value="algorithms"
                    className="mt-0 min-h-0 flex-1 overflow-hidden"
                  >
                    <AlgorithmStagePanel
                      workspaceId={workspace.id}
                      sourceVersionId={activeSource.id}
                      stage={nativeStage as DiscoveryStage}
                      stageState={
                        workspace.proposal_stage_states?.[nativeStage]
                      }
                      onOpenSource={(path) => {
                        setSelectedPath(path)
                        setAlgorithmTab("source")
                      }}
                      proposals={workspace.proposals ?? []}
                    />
                  </TabsContent>
                  <TabsContent
                    value="source"
                    className="mt-0 min-h-0 flex-1 overflow-hidden"
                  >
                    <PaperDocumentDock
                      embedded
                      manifest={activeSource.manifest}
                      sourceVersionId={activeSource.id}
                      sourceHash={activeSource.content_hash}
                      selectedPath={selectedPath}
                      sourceContent={sourceFile.data?.content ?? ""}
                      sourceContext={selectedSourceContext}
                      sourceLoading={sourceFile.isLoading}
                      sourceDraft={sourceDraft}
                      sourceDirty={sourceDirty}
                      sourceSaveError={sourceAutoSaveError === sourceDraft}
                      sourceSaving={updateSourceFile.isPending}
                      typstEntryPath={null}
                      typstDownloadEnabled={false}
                      typstPreview={false}
                      editable={selectedPathEditable}
                      locked={false}
                      highlightStartLine={null}
                      highlightEndLine={null}
                      workspaceKey={workspace.id}
                      onSelect={setSelectedPath}
                      onDelete={(path) => void removeSourcePath(path)}
                      onCreateFile={createSourceFile}
                      onCreateFolder={createSourceFolder}
                      onUpload={openSourceUpload}
                      uploading={uploadSource.isPending}
                      canDeletePath={canDeleteProposalPath}
                      onDraftChange={(value) => {
                        setSourceAutoSaveError(null)
                        setSourceDraft(value)
                      }}
                    />
                  </TabsContent>
                </Tabs>
              </aside>
            )}
          </div>
        )}
      </main>
    )
  }

  return (
    <div className="flex h-full min-h-0 overflow-hidden bg-background">
      <PaperWorkbenchHeader title={workspace.title} />
      {proposalMode ? (
        <ProposalWorkspaceFrame
          filesTriggerRef={filesTriggerRef}
          files={(dismiss) => (
            <ProposalFilesWorkspace
              key={workspace.id}
              project={workspace}
              activeSource={activeSource}
              templateDraft={
                nativeFinalStage
                  ? undefined
                  : {
                      ...templateDraftProps,
                      onChoose: () => {
                        dismiss()
                        openTemplateChooser()
                      },
                      onEnlarge: () => {
                        rememberProposalFileFocus()
                        dismiss()
                        setTemplateExpanded(true)
                      },
                      onDiscuss: () => {
                        rememberProposalFileFocus()
                        dismiss()
                        setTemplateDiscussion(true)
                      },
                      onEditStyle: (path) => {
                        if (openProposalFile(path)) dismiss()
                      },
                    }
              }
              nextAction={
                workspace.workflow_available &&
                (nativeFinalStage ? (
                  <div className="proposal-action-panel">
                    <ProposalRoadmap guidance={proposalGuidance} />
                    <div className="flex min-w-0 flex-col gap-2 px-3 pb-3">
                      <ProposalDecision
                        waiting={proposalGuidance.needsAuthor}
                        busy={proposalBusy || guidancePreparing}
                        modelReady={modelReady}
                        onAsk={(prompt) => {
                          dismiss()
                          sendProposalGuidance(prompt)
                        }}
                      />
                      <ProposalFinalizationSteps
                        {...chapterReview}
                        {...pdfReview}
                        onContinueEditing={() => {
                          rememberProposalFileFocus()
                          dismiss()
                          setReviewTab("checklist")
                          setProposalReviewOpen(true)
                        }}
                        onOpenHistory={() => {
                          rememberProposalFileFocus()
                          dismiss()
                          setProposalHistoryOpen(true)
                        }}
                        workspaceId={workspaceId}
                        sourceVersion={activeSource?.version}
                        template={appliedTemplate}
                        templateSelected={templateSelected}
                        templateItem={templates.items.find(
                          (item) => item.id === appliedTemplate?.id,
                        )}
                        templateLoading={
                          templates.loading ||
                          templates.apply.isPending ||
                          finalization.isLoading
                        }
                        onApplyLanguage={
                          appliedTemplate &&
                          !templates.failed &&
                          !finalization.isError
                            ? async (language) => {
                                await applyProposalTemplate(
                                  appliedTemplate.id,
                                  {
                                    ...appliedTemplate.parameters,
                                    layout_language: language,
                                  },
                                  false,
                                )
                              }
                            : undefined
                        }
                        onViewDesign={() => {
                          rememberProposalFileFocus()
                          dismiss()
                          setTemplateExpanded(true)
                        }}
                        onViewSample={(id) => {
                          const active = document.activeElement
                          templateSampleOrigin.current =
                            active instanceof HTMLElement ? active : null
                          dismiss()
                          setTemplateSample(id)
                        }}
                        onOpenChapter={(path) => {
                          if (openProposalFile(path)) dismiss()
                        }}
                        onChooseTemplate={() => {
                          dismiss()
                          openTemplateChooser()
                        }}
                        onRequestAssistant={(context) => {
                          dismiss()
                          requestFinalization(context)
                        }}
                        onOpenPdf={() => {
                          rememberProposalFileFocus()
                          dismiss()
                          setReviewTab("layout")
                          setProposalReviewOpen(true)
                        }}
                        onConfirmPdf={(build) => {
                          dismiss()
                          requestFinalConfirmation(build)
                        }}
                      />
                      {!modelReady && (
                        <p className="text-xs text-muted-foreground">
                          {t("paper.proposalGuidance.setupHint")}
                        </p>
                      )}
                      {finalization.isError && (
                        <div role="alert" className="text-xs text-destructive">
                          {t("paper.finalization.finalizationUnavailable")}
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              void finalization.refetch()
                            }}
                          >
                            {t("common.retry")}
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <ProposalGuidancePanel
                    guidance={proposalGuidance}
                    modelReady={modelReady}
                    busy={proposalBusy || guidancePreparing}
                    hasDraft={hasProposalDraft}
                    onConfigure={() => {
                      dismiss(openModelSettings)
                    }}
                    onStart={() => {
                      dismiss()
                      setShowProposalIntake(workspaceId)
                    }}
                    onAsk={(prompt) => {
                      dismiss()
                      sendProposalGuidance(prompt)
                    }}
                    onOpenChapter={(path) => {
                      if (openProposalFile(path)) dismiss()
                    }}
                    onReview={() => {
                      rememberProposalFileFocus()
                      dismiss()
                      setReviewTab("checklist")
                      setProposalReviewOpen(true)
                    }}
                  />
                ))
              }
              onOpenFile={(path) => {
                if (openProposalFile(path)) dismiss()
              }}
              onOpenHistory={() => {
                rememberProposalFileFocus()
                dismiss()
                setProposalHistoryOpen(true)
              }}
              onUploadSource={() => {
                rememberProposalFileFocus()
                dismiss()
                openSourceUpload()
              }}
              onCreateFile={createSourceFile}
              onCreateFolder={createSourceFolder}
              onDelete={(path) => void removeSourcePath(path)}
              canDelete={canDeleteProposalPath}
            />
          )}
        >
          {renderWorkbench()}
        </ProposalWorkspaceFrame>
      ) : workspace && rebuttalScope && activeSource ? (
        <ReadingPaneMode.Provider value="manuscript">
          <ProposalWorkspaceFrame
            key="manuscript"
            mode="manuscript"
            requestFilesKey={requestedNode?.key}
            files={(dismiss) => (
              <PaperRegionProvider
                workspaceId={workspace.id}
                onRequestAgent={requestRegionalAgent}
                onOpenFile={openSubmittedPaper}
              >
                <RebuttalWorkbench
                  key={rebuttalScope}
                  workspace={workspace}
                  onOpenSource={openSubmittedPaper}
                  history={versionHistory}
                  activityTitle={manuscriptActivity}
                  assistantBusy={proposalBusy || regionalRequests.length > 0}
                  canRegenerate={() => canAskRebuttal(dismiss)}
                  progress={progressPanel}
                  onRequestAgent={requestRegionalAgent}
                  onDiscuss={(region) => {
                    if (conversation?.editing) {
                      toast.info(t("paper.rebuttalPane.continueDraft"))
                      return
                    }
                    dismiss(() =>
                      setDiscussion({
                        scope: rebuttalScope,
                        region,
                        token: crypto.randomUUID(),
                      }),
                    )
                  }}
                  onAsk={(prompt) => askRebuttal(prompt, dismiss)}
                  onHistory={() => setProposalHistoryOpen(true)}
                  requestedNode={requestedNode}
                  onVisited={() => setNodeRequest(undefined)}
                  onAnnotate={(region) =>
                    setAnnotationTarget((current) => ({
                      scope: rebuttalScope,
                      region,
                      key: (current?.key ?? 0) + 1,
                    }))
                  }
                  annotationDock={
                    <RebuttalAnnotations
                      discussionDrafts={discussionCache.drafts}
                      renderReplyActions={(region) => (
                        <ReplyCheck
                          region={region}
                          workspaceId={workspace.id}
                          dialog
                        />
                      )}
                      workspaceId={workspace.id}
                      workspace={workspace}
                      onAsk={(prompt) => askRebuttal(prompt, dismiss)}
                      target={
                        annotationTarget?.scope === rebuttalScope
                          ? annotationTarget
                          : null
                      }
                      onRequestAgent={requestRegionalAgent}
                    />
                  }
                />
              </PaperRegionProvider>
            )}
          >
            <div className="min-h-0 flex-1">{renderWorkbench()}</div>
          </ProposalWorkspaceFrame>
          {paperReader?.scope === rebuttalScope && (
            <RebuttalSourceDialog
              source={activeSource}
              mainPath={mainPaperPath(
                activeSource,
                activeMetadata(workspace, regionalSnapshot.data),
              )}
              initialPath={paperReader.path}
              onClose={() => setPaperReader(null)}
            />
          )}
        </ReadingPaneMode.Provider>
      ) : (
        renderWorkbench()
      )}
      {proposalMode && versionHistory}
      {proposalMode && proposalReviewOpen && (
        <ProposalReviewDialog
          key={workspaceId}
          workspaceId={workspaceId}
          open={proposalReviewOpen}
          onOpenChange={setProposalReviewOpen}
          chapters={
            chapters.length
              ? chapters
              : hasProposalDraft && proposalManifest.includes(proposalEntryPath)
                ? [
                    {
                      id: "document",
                      path: proposalEntryPath,
                      title: proposalEntryPath,
                      status: null,
                      has_content: true,
                    },
                  ]
                : []
          }
          unresolved={proposalGuidance.review.unresolved}
          render={proposalRender}
          layoutRevision={finalizationRevision}
          prepareLayout={beforeProposalRender}
          reviewStatus={chapterReview.reviewStatus}
          reviewPending={chapterReview.reviewPending}
          onReviewChapter={
            nativeFinalStage ? chapterReview.onReviewChapter : undefined
          }
          pdfReview={
            nativeFinalStage
              ? {
                  ...pdfReview,
                  onOpenHistory: () => {
                    setProposalReviewOpen(false)
                    setProposalHistoryOpen(true)
                  },
                  onConfirmPdf: (build) => {
                    setProposalReviewOpen(false)
                    requestFinalConfirmation(build)
                  },
                }
              : undefined
          }
          onRequestFinalization={
            isMarkdownProposal
              ? (context) => {
                  setProposalReviewOpen(false)
                  requestFinalization(context)
                }
              : undefined
          }
          templates={templates}
          projectTitle={workspace.title}
          initialTab={reviewTab}
          onApplyTemplate={applyProposalTemplate}
          onPreviewSample={(id) => {
            const active = document.activeElement
            templateSampleOrigin.current =
              active instanceof HTMLElement ? active : null
            setTemplateSample(id)
          }}
          onRestoreFocus={restoreProposalFileFocus}
          onOpenChapter={(path) => {
            const opened = openProposalFile(path, false)
            if (opened) setProposalReviewOpen(false)
            return opened
          }}
        />
      )}
      {proposalMode && proposalFile?.workspaceId === workspaceId && (
        <ProposalFileDialog
          key={`${workspaceId}:${proposalFile.path}`}
          target={proposalFile}
          chapterReview={nativeFinalStage ? chapterReview : undefined}
          activeSource={activeSource}
          onClose={() => setProposalFile(null)}
          onOpenFile={(path) => {
            openProposalFile(path, false)
          }}
          onRequestAgent={requestRegionalAgent}
          onRestoreFocus={restoreProposalFileFocus}
        />
      )}

      {proposalMode && (
        <>
          <Dialog open={templateExpanded} onOpenChange={setTemplateExpanded}>
            <DialogContent
              className="flex h-[min(90dvh,60rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl"
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                templateDraftHeading.current?.focus()
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                if (!proposalReviewOpen && !templateDiscussion)
                  requestAnimationFrame(restoreProposalFileFocus)
              }}
            >
              <DialogHeader className="shrink-0 border-b px-4 py-3 pr-12 text-left">
                <DialogTitle ref={templateDraftHeading} tabIndex={-1}>
                  {t("paper.templates.draftTitle")}
                </DialogTitle>
                <DialogDescription className="sr-only">
                  {t("paper.templates.draftHint")}
                </DialogDescription>
              </DialogHeader>
              <div className="min-h-0 flex-1">
                <ProposalTemplateDraftBody
                  {...templateDraftProps}
                  onChoose={() => {
                    setTemplateExpanded(false)
                    openTemplateChooser(false)
                  }}
                  onDiscuss={() => {
                    setTemplateExpanded(false)
                    setTemplateDiscussion(true)
                  }}
                  onEditStyle={(path) => {
                    if (openProposalFile(path, false))
                      setTemplateExpanded(false)
                  }}
                />
              </div>
            </DialogContent>
          </Dialog>
          <Dialog
            open={Boolean(templateSample)}
            onOpenChange={(open) => {
              if (!open) setTemplateSample(null)
            }}
          >
            <DialogContent
              className="flex h-[min(85dvh,56rem)] flex-col sm:max-w-4xl"
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                templateSampleHeading.current?.focus()
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                requestAnimationFrame(() => {
                  const origin = templateSampleOrigin.current
                  if (origin?.isConnected) origin.focus()
                  else restoreProposalFileFocus()
                })
              }}
            >
              <DialogHeader className="shrink-0 pr-8">
                <DialogTitle ref={templateSampleHeading} tabIndex={-1}>
                  {t("paper.templates.sampleTitle", {
                    name:
                      templates.items.find((item) => item.id === templateSample)
                        ?.name ?? "",
                  })}
                </DialogTitle>
                <DialogDescription>
                  {t("paper.templates.sampleHint")}
                </DialogDescription>
              </DialogHeader>
              <div className="min-h-0 flex-1">
                {templateSample && (
                  <ProposalTemplateAsset
                    templateId={templateSample}
                    version={
                      templates.items.find((item) => item.id === templateSample)
                        ?.version ?? ""
                    }
                    kind="sample.pdf"
                    title={t("paper.templates.sample")}
                  />
                )}
              </div>
            </DialogContent>
          </Dialog>
          <Dialog
            open={templateDiscussion}
            onOpenChange={setTemplateDiscussion}
          >
            <DialogContent
              className="sm:max-w-xl"
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                requestAnimationFrame(restoreProposalFileFocus)
              }}
            >
              <DialogHeader>
                <DialogTitle>{t("paper.templates.discuss")}</DialogTitle>
                <DialogDescription>
                  {t("paper.templates.discussHint")}
                </DialogDescription>
              </DialogHeader>
              <p className="text-xs text-muted-foreground">
                {templates.selected?.name ?? t("paper.templates.defaultName")}
              </p>
              <Textarea
                aria-label={t("paper.templates.feedback")}
                value={templateFeedback}
                onChange={(event) => setTemplateFeedback(event.target.value)}
                placeholder={t("paper.templates.feedbackPlaceholder")}
                className="min-h-28"
              />
              <DialogFooter>
                {!modelReady && (
                  <Button
                    variant="outline"
                    disabled={
                      configurationLocked || settingsControls.modelUpdating
                    }
                    onClick={openModelSettings}
                  >
                    {t("paper.model.configure")}
                  </Button>
                )}
                <Button
                  disabled={
                    !modelReady || proposalBusy || !templateFeedback.trim()
                  }
                  onClick={() => {
                    const paths = (
                      templates.selected?.style_paths ?? [
                        "styles/nsfc-proposal.typ",
                      ]
                    ).filter((path) => activeSource?.manifest.includes(path))
                    sendProposalGuidance(
                      t("paper.templates.discussPrompt", {
                        template: `${templates.selectedId}@${templates.selection?.templateVersion ?? templates.selected?.version ?? "legacy"}`,
                        version: activeSource?.id ?? "",
                        hash: activeSource?.content_hash ?? "",
                        preview: `${proposalRender.result?.source_version_id ?? "none"} / ${proposalRender.result?.source_hash ?? "none"}`,
                        paths: [
                          ...(activeSource?.manifest.includes(
                            "proposal-layout.json",
                          )
                            ? ["proposal-layout.json"]
                            : []),
                          ...paths,
                        ].join("\n"),
                        feedback: templateFeedback.trim(),
                      }),
                    )
                    setTemplateDiscussion(false)
                    setTemplateFeedback("")
                  }}
                >
                  {t("paper.templates.sendFeedback")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )}

      {!autoWorkflow && activeSource && (
        <Dialog
          open={editingSource}
          onOpenChange={(open) => {
            if (open) {
              setEditingSource(true)
              return
            }
            setSourceDraft(sourceFile.data?.content ?? "")
            setEditingSource(false)
          }}
        >
          <DialogContent className="flex h-[min(88vh,56rem)] max-w-[min(94vw,88rem)] flex-col gap-0 overflow-hidden p-0">
            <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12">
              <DialogTitle className="truncate text-sm">
                {selectedPath ?? t("paper.editor.selectFile")}
              </DialogTitle>
              <DialogDescription>
                {t("paper.editor.dialogDescription")}
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 flex-1 overflow-hidden">
              <PaperSourceManager
                workspaceId={workspace.id}
                manifest={activeSource.manifest}
                sourceVersionId={activeSource.id}
                sourceHash={activeSource.content_hash}
                selectedPath={selectedPath}
                sourceContent={sourceFile.data?.content ?? ""}
                sourceContext={selectedSourceContext}
                sourceLoading={sourceFile.isLoading}
                typstPreview={false}
                typstEntryPath={workspace.proposal_entry_path}
                typstDownloadEnabled={Boolean(workspace.proposal_entry_path)}
                editing={editingSource}
                editable={selectedPathEditable}
                sourceDraft={sourceDraft}
                highlightStartLine={null}
                highlightEndLine={null}
                sidebarExpanded={false}
                saving={updateSourceFile.isPending}
                onSelect={setSelectedPath}
                onDelete={(path) => void removeSourcePath(path)}
                onCreateFile={createSourceFile}
                onCreateFolder={createSourceFolder}
                onUpload={openSourceUpload}
                uploading={uploadSource.isPending}
                locked={false}
                canDeletePath={canDeleteProposalPath}
                onSidebarChange={() => undefined}
                onEdit={() => setEditingSource(true)}
                onCancelEdit={() => {
                  setSourceDraft(sourceFile.data?.content ?? "")
                  setEditingSource(false)
                }}
                onDraftChange={setSourceDraft}
                onSave={() => void saveSourceDraft()}
                showNavigator={false}
              />
            </div>
          </DialogContent>
        </Dialog>
      )}

      <PaperSourceUploadDialog
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        onCloseAutoFocus={proposalMode ? restoreProposalFileFocus : undefined}
        purpose={uploadPurpose}
        files={pendingFiles}
        setFiles={setPendingFiles}
        pending={uploadSource.isPending}
        onUpload={async () => {
          try {
            await uploadSource.mutateAsync({
              files: pendingFiles,
              purpose: uploadPurpose,
            })
            if (workspace.mode === "algorithm" && uploadPurpose === "source") {
              setAlgorithmIntakeOpen(false)
            }
            setPendingFiles([])
            setUploadOpen(false)
            toast.success(
              t(
                uploadPurpose === "project_context"
                  ? "paper.source.projectContext.uploaded"
                  : "paper.source.uploaded",
              ),
            )
          } catch (error) {
            toast.error(
              errorMessage(
                error,
                t("paper.source.projectContext.uploadFailed"),
              ),
            )
          }
        }}
      />

      <AgentSettingsDialog
        controls={settingsControls}
        open={settingsWorkspaceId === workspaceId}
        disabled={configurationLocked}
        onClose={() =>
          setSettingsWorkspaceId((current) =>
            current === workspaceId ? null : current,
          )
        }
      />
    </div>
  )
}
