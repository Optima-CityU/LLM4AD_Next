import type { ProposalChapter } from "./proposalDocument.ts"
import {
  type ProposalWritingEvent,
  parseProposalWritingLedger,
} from "./proposalWritingLog.ts"

export type ProposalMilestone =
  | "new"
  | "direction"
  | "evidence"
  | "plan"
  | "draft"
  | "review"
export type ProposalPhase = 0 | 1 | 2 | 3 | 4 | 5 | 6

export type ProposalGuidanceInput = {
  stateText?: string | null
  logText?: string | null
  chapters: readonly ProposalChapter[]
  manifest: readonly string[]
  hasStarted: boolean
}

export type ProposalGuidance = {
  milestone: ProposalMilestone
  stateStatus: "missing" | "malformed" | "valid"
  currentPhase: ProposalPhase | null
  completedMilestones: Exclude<ProposalMilestone, "new">[]
  needsAuthor: {
    source: "phase_review" | "ledger"
    phase: ProposalPhase | null
    summary: string | null
    options: string[]
    questions: string[]
  } | null
  primaryChapterPath: string | null
  stage?: {
    topic: string | null
    summary: string | null
    evidence: string[]
    chapters: ProposalChapter[]
  }
  review: { drafted: number; total: number; unresolved: string[] }
}

const phaseChapters: Record<ProposalPhase, readonly string[]> = {
  0: ["S4"],
  1: ["S2", "S1", "S4"],
  2: ["S3", "S4"],
  3: ["S6", "S1", "S2", "S3"],
  4: ["S7", "S4"],
  5: ["S9", "S8", "S5"],
  6: [],
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asPhase(value: unknown): ProposalPhase | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 6
    ? (value as ProposalPhase)
    : null
}

function readState(text: ProposalGuidanceInput["stateText"]): {
  status: ProposalGuidance["stateStatus"]
  phase: ProposalPhase | null
  review?: Record<string, unknown>
  reviews?: Record<string, unknown>
  topic?: string
} {
  if (text == null) return { status: "missing", phase: null }
  try {
    const state = asRecord(JSON.parse(text))
    const phase = asPhase(state?.current_phase)
    if (phase !== null) {
      const reviews = asRecord(state?.phase_reviews)
      const review = asRecord(reviews?.[phase])
      const topic = asRecord(state?.project_info)?.topic
      return {
        status: "valid",
        phase,
        review,
        reviews,
        topic: typeof topic === "string" ? topic.trim() : undefined,
      }
    }
  } catch {
    // Unreadable state must not hide independently saved chapters or ledger entries.
  }
  return { status: "malformed", phase: null }
}

function ledgerPhase(text: string | undefined): ProposalPhase | null {
  const label = text?.trim() ?? ""
  const match =
    /^(?:(?:phase|阶段)\s*)?([0-6])(?:$|[\s:：—–-])/i.exec(label) ??
    /^第\s*([0-6])\s*阶段/.exec(label)
  return match ? asPhase(Number(match[1])) : null
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value.flatMap((item) =>
        typeof item === "string" && item.trim() ? [item.trim()] : [],
      ),
    ),
  ]
}

function latestLedgerContext(
  entries: readonly ProposalWritingEvent[],
  currentPhase: ProposalPhase | null,
) {
  let phase: ProposalPhase | null = null
  let pending: ProposalWritingEvent | undefined
  let affected: readonly string[] = []
  let summary: string | undefined
  let evidence: string[] = []
  for (const entry of entries) {
    const recordedPhase = ledgerPhase(entry.phase)
    if (recordedPhase !== null && recordedPhase !== phase) {
      // Entries without a phase inherit the last labeled phase. When no saved
      // state is available, only the most recent ledger phase gives context.
      if (currentPhase === null || recordedPhase === currentPhase) {
        pending = undefined
        affected = []
        summary = undefined
        evidence = []
      }
      phase = recordedPhase
    }
    if (currentPhase !== null && phase !== null && phase !== currentPhase)
      continue
    // [] explicitly clears questions; omission does not settle an earlier question.
    if (entry.openQuestions !== undefined) pending = entry
    if (entry.affectedChapters?.length) affected = entry.affectedChapters
    if (entry.summary) summary = entry.summary.trim()
    if (entry.evidence) evidence = textList(entry.evidence)
  }
  return { phase: currentPhase ?? phase, pending, affected, summary, evidence }
}

const milestonePhases: Record<
  Exclude<ProposalMilestone, "new">,
  readonly ProposalPhase[]
> = {
  direction: [0],
  evidence: [1, 2],
  plan: [3],
  draft: [4, 5],
  review: [6],
}
const completedPhaseStatuses = new Set([
  "confirmed",
  "approved",
  "accepted",
  "completed",
  "author_confirmed",
  "已确认",
  "阶段完成",
])

/** Only explicit phase decisions can color a roadmap step as completed. */
function completedMilestones(
  reviews: Record<string, unknown> | undefined,
  entries: readonly ProposalWritingEvent[],
): ProposalGuidance["completedMilestones"] {
  const phases = new Map<ProposalPhase, boolean>()
  for (const entry of entries) {
    const phase = ledgerPhase(entry.phase)
    if (phase === null || entry.kind !== "author_decision" || !entry.status)
      continue
    phases.set(
      phase,
      completedPhaseStatuses.has(entry.status.trim().toLowerCase()),
    )
  }
  for (const [label, value] of Object.entries(reviews ?? {})) {
    const phase = /^[0-6]$/.test(label) ? asPhase(Number(label)) : null
    const review = asRecord(value)
    if (phase === null || !review || typeof review.status !== "string") continue
    phases.set(
      phase,
      completedPhaseStatuses.has(review.status.trim().toLowerCase()),
    )
  }
  return (
    Object.keys(milestonePhases) as ProposalGuidance["completedMilestones"]
  ).filter((milestone) =>
    milestonePhases[milestone].every((phase) => phases.get(phase) === true),
  )
}

function isEvidence(chapter: ProposalChapter): boolean {
  return chapter.id === "S2" || chapter.id === "S4"
}

function recommendMilestone(
  phase: ProposalPhase | null,
  drafted: readonly ProposalChapter[],
  started: boolean,
): ProposalMilestone {
  if (!started) return "new"
  if (phase === 6) return "review"
  if (phase === 4 || phase === 5) return "draft"
  if (phase === 3) return "plan"
  if (phase === 1 || phase === 2) return "evidence"
  if (phase === 0) {
    return drafted.some(isEvidence) ? "evidence" : "direction"
  }
  if (drafted.some((chapter) => !isEvidence(chapter))) return "draft"
  return drafted.length ? "evidence" : "direction"
}

function primaryChapter(
  drafted: readonly ProposalChapter[],
  phase: ProposalPhase | null,
  affected: readonly string[],
): string | null {
  const preferred = phase === null ? [] : phaseChapters[phase]
  for (const id of preferred) {
    const chapter = drafted.find((item) => item.id === id)
    if (chapter) return chapter.path
  }
  for (const key of affected) {
    const chapter = drafted.find((item) => item.id === key || item.path === key)
    if (chapter) return chapter.path
  }
  return (drafted.find((item) => item.id !== "S4") ?? drafted[0])?.path ?? null
}

/**
 * Recommend where to resume without inferring approval or blocking any action.
 *
 * Args:
 *   input: Saved state and ledger texts, active source chapters and manifest,
 *     and whether the author has started work outside those files.
 *
 * Returns:
 *   A milestone, explicit pending author input, and paths/counts backed by
 *   the active source. A ledger phase can guide recovery but is not current state.
 */
export function deriveProposalGuidance({
  stateText,
  logText,
  chapters,
  manifest,
  hasStarted,
}: ProposalGuidanceInput): ProposalGuidance {
  const state = readState(stateText)
  const parsedLog = logText == null ? null : parseProposalWritingLedger(logText)
  const entries = parsedLog?.ok ? parsedLog.entries : []
  const context = latestLedgerContext(entries, state.phase)
  const review = state.review
  const questions = textList([
    ...(review?.status === "awaiting_author" ? textList(review.questions) : []),
    ...textList(context.pending?.openQuestions),
  ])
  let needsAuthor: ProposalGuidance["needsAuthor"] = null
  if (review?.status === "awaiting_author") {
    needsAuthor = {
      source: "phase_review",
      phase: state.phase,
      summary:
        typeof review.summary === "string"
          ? review.summary.trim() || null
          : null,
      options: textList(review.options),
      questions,
    }
  } else if (context.pending && questions.length) {
    needsAuthor = {
      source: "ledger",
      phase: context.phase,
      summary: context.pending.summary ?? context.pending.title,
      options: [],
      questions,
    }
  }

  const paths = new Set(manifest)
  const activeChapters = chapters.filter(
    (chapter) =>
      /\.(md|markdown)$/i.test(chapter.path) && paths.delete(chapter.path),
  )
  const drafted = activeChapters.filter(
    (chapter) => chapter.has_content === true,
  )
  const started = Boolean(
    hasStarted ||
      drafted.length ||
      entries.length ||
      needsAuthor ||
      context.phase,
  )

  // A live direction decision takes precedence over an initial bibliography.
  const milestone =
    context.phase === 0 && needsAuthor
      ? "direction"
      : recommendMilestone(context.phase, drafted, started)
  const primaryChapterPath = primaryChapter(
    drafted,
    context.phase,
    context.affected,
  )
  const result: ProposalGuidance = {
    milestone,
    stateStatus: state.status,
    currentPhase: state.phase,
    completedMilestones: completedMilestones(state.reviews, entries),
    needsAuthor,
    primaryChapterPath,
    review: {
      drafted: drafted.length,
      total: activeChapters.length,
      unresolved: questions,
    },
  }
  if (milestone !== "new" && milestone !== "review") {
    const ids = new Set(
      milestonePhases[milestone].flatMap((phase) => phaseChapters[phase]),
    )
    const chapters = activeChapters.filter(
      (chapter) =>
        milestone === "draft" ||
        ids.has(chapter.id) ||
        chapter.path === primaryChapterPath ||
        context.affected.includes(chapter.path) ||
        context.affected.includes(chapter.id),
    )
    result.stage = {
      topic: state.topic || null,
      summary:
        context.summary &&
        context.summary !== needsAuthor?.summary &&
        !questions.includes(context.summary)
          ? context.summary
          : null,
      evidence: context.evidence,
      chapters: chapters.length ? chapters : activeChapters,
    }
  }
  return result
}
