import type {
  AutoDesignFile,
  AutoDesignSessionResponse,
  AutoDesignTaskContext,
  TaskResponse,
} from "@/client"

export type DesignBrief = {
  objective: string
  inputs?: string
  outputs?: string
  constraints?: string
  metrics?: string
  method?: string
}
export type DesignModule = {
  id: string
  title: string
  description: string
  paths: string[]
  depends_on: string[]
}
export type DesignEvidence = {
  area: "run" | "input"
  path: string
  start_line?: number
  end_line?: number
  revision?: string
  candidate_id?: string
  field?: string
  stale?: boolean
}
export type DesignFinding = {
  id: string
  title: string
  detail: string
  evidence: DesignEvidence[]
}
export type DesignSuggestion = {
  id: string
  title: string
  detail: string
  config_patch?: Record<string, unknown>
  paths?: string[]
}
export type DesignPublications = {
  selected_changes?: DesignSuggestion[]
  design_brief?: DesignBrief
  design_graph?: DesignModule[]
  analysis_findings?: DesignFinding[]
  optimization_plan?: DesignSuggestion[]
}
export type DesignCandidate = {
  id: string
  name: string
  generation?: number | null
  score?: number | null
  metrics: Record<string, number>
  error?: string | null
  evidence?: DesignEvidence
  pareto?: boolean
  parent_ids?: string[]
}
export type PopulationStats = {
  total: number
  count: number
  failed: number
  missing: number
  min: number | null
  max: number | null
  q1: number | null
  median: number | null
  q3: number | null
  mean: number | null
  std: number | null
}
export type PopulationDistribution = PopulationStats & {
  metric: string | null
  bins: { low: number; high: number; count: number }[]
  generations: (PopulationStats & { id: number })[]
  islands: (PopulationStats & { id: number })[]
}
export type DesignResults = {
  population?: {
    source: "checkpoint" | "candidates"
    generation: number | null
    partial: boolean
    metrics: PopulationDistribution[]
  }
  candidates: DesignCandidate[]
  baseline?: Record<string, number>
  directions?: Record<string, "min" | "max">
  units?: Record<string, string>
  duration_seconds?: number | null
  basis?: string | null
  best_id?: string | null
  has_best_code: boolean
  failures?: string[]
  partial?: boolean
  total?: number
  successful?: number
  best_evidence?: DesignEvidence
  logs?: DesignEvidence[]
}
export type DesignChildRequest = {
  taskId: string
  seed: "input" | "best"
  suggestions: DesignSuggestion[]
}
export type DesignStudioProps = {
  session: AutoDesignSessionResponse
  context: AutoDesignTaskContext
  artifacts: DesignPublications
  busy: boolean
  onAsk: (text: string) => boolean
  onDiscuss?: (prompt: string, label: string) => boolean
  onChild: (request: DesignChildRequest) => void
  onFocusNode?: (id: string) => void
  onReports?: () => void
  onMemory: () => void
}
export type DesignBuildProps = DesignStudioProps & {
  files: AutoDesignFile[]
  onOpenFile: (path?: string) => void
  onAnnotateFile?: (path: string) => void
  references?: AutoDesignFile[]
  onOpenReferences: (path?: string) => void
  onAddReference?: () => void
  onSetup: () => void
  ready: boolean
  dirty: boolean
  onEditBrief: (brief: DesignBrief) => void
  onParameters: () => void
  report: Record<string, unknown>
}
export type DesignHistoryProps = {
  taskId: string
  onClose: () => void
  sessionId?: string
  onBranch?: (task: TaskResponse) => void
}
// Journal reads are bounded, oldest to newest. Select another variant by task_id.
export type DesignJournalKind =
  | "brief"
  | "graph"
  | "edit"
  | "validate"
  | "publish"
  | "child"
  | "parameters"
  | "sync"
export type DesignJournalVariant = {
  id: string
  name: string
  status: string
  tag: string | null
  parent_id: string | null
  group_id: string | null
  created_at: string
  version_time: string
}
export type DesignJournalFile = { path: string; sha256: string; size: number }
export type DesignJournalEvent = {
  id: string
  workspace_id: string
  task_id: string | null // actual event origin, null means pre-task draft
  created_at: string
  kind: DesignJournalKind
  previous_event_id: string | null // compare the two events' files and config
  project_path: string | null // relative to source, e.g. draft/demo
  revision: string | null // SHA-256 of the safe snapshot manifest
  files: DesignJournalFile[]
  truncated: boolean
  config: Record<string, unknown> | null
  validation: {
    status: string
    checks: Record<string, unknown>[]
    error?: string
    project_revision?: string
  } | null
  details: {
    title?: string
    summary?: string
    path?: string
    seed?: string
    parent_id?: string
    resolution?: string
    changes?: Record<string, { before: unknown; after: unknown }>
    turn_id?: string
    ordinal?: number
  }
}
export type DesignJournal = {
  task_id: string | null
  workspace_id: string | null
  root_task_id: string | null
  source_task_id: string | null
  provenance: "draft" | "exact" | "inherited" | "legacy"
  variants: DesignJournalVariant[]
  events: DesignJournalEvent[]
  truncated: boolean
}
export type DesignSnapshot = DesignJournalFile & {
  event_id: string
  content: string
}

import { Llm4AdAutodesignService } from "@/client"

export async function getDesignResults(
  sessionId: string,
  taskId: string,
): Promise<DesignResults> {
  const data = await Llm4AdAutodesignService.operate({
    sessionId,
    requestBody: { operation: "results", task_id: taskId },
  })
  return data as DesignResults
}

export async function getDesignJournal(
  taskId: string,
  sessionId?: string,
): Promise<DesignJournal> {
  return (await Llm4AdAutodesignService.readDesignJournal({
    taskId: taskId || undefined,
    workspaceId: taskId ? undefined : sessionId,
  })) as DesignJournal
}
export async function getDesignSnapshot(
  taskId: string,
  sessionId: string | undefined,
  eventId: string,
  path: string,
): Promise<DesignSnapshot> {
  return (await Llm4AdAutodesignService.readDesignSnapshot({
    taskId: taskId || undefined,
    workspaceId: taskId ? undefined : sessionId,
    eventId,
    path,
  })) as DesignSnapshot
}
