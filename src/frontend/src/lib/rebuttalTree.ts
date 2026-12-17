import type {
  PaperRegion,
  PaperReviewResponse,
  PaperWorkspaceDetail,
  RebuttalEntry,
  RebuttalGlobalResponse,
} from "@/client"

export type RebuttalStep = "reports" | "replies" | "summary"

export type RebuttalQuestion = {
  id: string
  text: string
  label: string
  severity: string
  type: string
  evidence: string
  move: string
  refs: string[]
  regions: PaperRegion[]
}

export type RebuttalReply = {
  key: string
  id: string
  title: string
  response: string
  refs: string[]
  evidence: RebuttalEntry["evidence_status"]
  questions: RebuttalQuestion[]
  unresolved: string[]
  stale: boolean
  shared: boolean
  region?: PaperRegion
  titleRegion?: PaperRegion
}

export type RebuttalReport = {
  id: string
  label: string
  title: string
  original: string
  url: string
  review?: PaperReviewResponse
  region?: PaperRegion
  summary: string
  analysis: PaperRegion[]
  questions: RebuttalQuestion[]
  replies: RebuttalReply[]
  shared: RebuttalQuestion[]
  pending: RebuttalQuestion[]
  covered: number
}

type Manuscript = Pick<
  PaperWorkspaceDetail,
  | "source_versions"
  | "active_source_version_id"
  | "reviews"
  | "rebuttal_entries"
  | "rebuttal_context"
  | "rebuttal_output"
  | "chair_message"
  | "proposal_stage_states"
>

type Fields = Record<string, unknown>

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {}
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(fields) : []
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function lines(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : []
}

/** UUID-shaped aliases cannot refer to an entirely different platform report. */
function conflictingAlias(alias: string, id: string) {
  const normalized = alias
    .toLowerCase()
    .replace(/^urn:uuid:/, "")
    .replace(/[{}-]/g, "")
  return (
    /^[0-9a-f]{32}$/.test(normalized) &&
    normalized !== id.toLowerCase().replace(/-/g, "")
  )
}

/** Collapse exact replays only. Conflicting uses of an ID are never write targets. */
function distinct<T extends { id?: string | null }>(items: T[]) {
  const byId = new Map<string, T>()
  const ambiguous = new Set<string>()
  const rows = items.filter((item) => {
    if (!item.id) return true
    const first = byId.get(item.id)
    if (first) {
      if (JSON.stringify(first) === JSON.stringify(item)) return false
      ambiguous.add(item.id)
    } else byId.set(item.id, item)
    return true
  })
  const reliable = (id: string | null | undefined) =>
    typeof id === "string" &&
    id.length > 0 &&
    id.trim() === id &&
    !ambiguous.has(id)
  return { rows, reliable }
}

/** Project only saved identifiers. Display labels, row numbers and prose never bind a report. */
export function buildRebuttalTree(
  workspace: Manuscript,
  regions: PaperRegion[] = [],
) {
  const context = workspace.rebuttal_context ?? {}
  const intake = fields(context.intake)
  const baseline = fields(context.baseline)
  const analysis = fields(context.analysis)
  const rendered = fields(context.rendered)
  const output = workspace.rebuttal_output
  // Never resurrect an earlier submission after an author explicitly cleared the text.
  const legacyOutput =
    output || typeof rendered.text === "string"
      ? {}
      : fields(context.compliance)
  const sourceId = workspace.active_source_version_id
  const source = workspace.source_versions?.find(
    (version) => version.id === sourceId,
  )
  const reviews = workspace.reviews ?? []
  const sources = records(intake.reviewer_sources)
  const byId = new Map<string, RebuttalReport>()
  const aliases = new Map<string, string | null>()
  const unlinkedReports: string[] = []
  const excluded = new Set(
    reviews
      .filter((r) => sourceId && r.source_version_id !== sourceId)
      .map((r) => r.id),
  )
  const index = new Map(regions.map((region) => [region.id, region]))
  const regionFor = (id: string, kind: string, owner?: string) => {
    const region = index.get(id)
    if (region?.kind !== kind || !region.revision) return
    if (
      region.review_id &&
      owner &&
      region.review_id !== owner &&
      aliases.get(region.review_id) !== owner
    )
      return
    return region
  }
  const register = (alias: string, id: string) => {
    if (!alias || alias.trim() !== alias) return
    const invalid =
      !id ||
      conflictingAlias(alias, id) ||
      (aliases.has(alias) && aliases.get(alias) !== id)
    aliases.set(alias, invalid ? null : id)
  }
  const resolve = (identity: unknown) =>
    byId.get(aliases.get(text(identity)) ?? "")
  const addReport = (id: string, review?: PaperReviewResponse) => {
    if (!id || byId.has(id) || excluded.has(id)) return
    const record = sources.find((item) => item.review_id === id)
    const url = text(record?.source_url)
    const region = review && regionFor(`review:${id}`, "review_original", id)
    // Metadata and evidence can refresh in either order after a correction.
    const outOfDate = region?.source_refs?.some(
      (ref) =>
        ref.status === "current" &&
        ref.review_id === id &&
        ref.version &&
        review?.content_hash &&
        ref.version !== review.content_hash,
    )
    register(id, id)
    byId.set(id, {
      id,
      review,
      label: review?.reviewer_label || text(record?.display_label) || id,
      title: review ? text(review.title) : text(record?.title),
      original: text(record?.review_markdown),
      url: /^https?:\/\//i.test(url) ? url : "",
      region: outOfDate ? undefined : region,
      summary: "",
      analysis: [],
      questions: [],
      replies: [],
      shared: [],
      pending: [],
      covered: 0,
    })
  }
  for (const review of reviews) addReport(review.id, review)
  for (const record of sources) {
    const id = text(record.review_id)
    // A report quoted only in a legacy intake is readable without a live review object.
    if (text(record.review_markdown)) {
      if (!id || excluded.has(id))
        unlinkedReports.push(text(record.review_markdown))
      else addReport(id)
    }
    register(text(record.reviewer_id), id)
  }
  for (const card of records(analysis.reviewer_cards)) {
    const report = resolve(card.reviewer_id)
    if (!report) continue
    report.summary =
      lines(card.primary_concerns).join(" · ") || text(card.attitude)
    report.analysis = regions.filter(
      (region) =>
        report.review &&
        region.kind === "reviewer_analysis" &&
        region.id.startsWith(`reviewer:${card.reviewer_id}:`) &&
        (!region.review_id || region.review_id === report.id),
    )
  }

  const concerns = distinct(
    records(analysis.concerns).map((item) => ({
      id: text(item.id),
      reviewer: text(item.reviewer_id),
      text: text(item.concern),
      label: text(item.label),
      severity: text(item.severity),
      type: text(item.concern_type),
      evidence: text(item.answer_source),
      move: text(item.draft_move),
      refs: lines(item.source_refs),
    })),
  )
  const owned = new Map<
    string,
    { report: RebuttalReport; question: RebuttalQuestion }
  >()
  const unlinkedQuestions: RebuttalQuestion[] = []
  for (const item of concerns.rows) {
    const report = resolve(item.reviewer)
    const question: RebuttalQuestion = { ...item, regions: [] }
    if (!report || !concerns.reliable(item.id) || !item.text.trim()) {
      if (item.text) unlinkedQuestions.push(question)
      continue
    }
    for (const field of [
      "concern",
      "answer_source",
      "draft_move",
      "concern_type",
      "severity",
    ]) {
      const region =
        report.review &&
        regionFor(`concern:${item.id}:${field}`, "baseline_concern", report.id)
      if (region) question.regions.push(region)
      if (field === "concern" && region) question.text = region.content
    }
    owned.set(item.id, { report, question })
    report.questions.push(question)
  }

  const covered = new Set<string>()
  const versions = fields(context.reply_review_versions)
  const changed = new Set(lines(context.reply_concerns_changed))
  const replies = distinct(workspace.rebuttal_entries ?? [])
  const unlinked: RebuttalReply[] = []
  const point = (
    entry:
      | NonNullable<Manuscript["rebuttal_entries"]>[number]
      | RebuttalGlobalResponse,
    key: string,
    report?: RebuttalReport,
  ): RebuttalReply => {
    const shared = key === "shared"
    const id = shared ? "global" : "id" in entry ? text(entry.id) : ""
    const questions: RebuttalQuestion[] = []
    const unresolved: string[] = []
    for (const questionId of new Set(lines(entry.concern_ids))) {
      const match = owned.get(questionId)
      if (match && (shared || match.report === report)) {
        questions.push(match.question)
        if (shared) match.report.shared.push(match.question)
      } else unresolved.push(questionId)
    }
    const kind = shared ? "rebuttal_global" : "rebuttal_entry"
    const canTarget = shared || Boolean(report?.review)
    const region = canTarget
      ? regionFor(`rebuttal:${id}:response`, kind, report?.id)
      : undefined
    const titleRegion = canTarget
      ? regionFor(`rebuttal:${id}:title`, kind, report?.id)
      : undefined
    const response = region?.content ?? text(entry.response)
    if (response.trim())
      for (const question of questions) covered.add(question.id)
    const basis = text(versions[id])
    return {
      id,
      key,
      shared,
      questions,
      unresolved,
      region,
      titleRegion,
      response,
      title: titleRegion?.content ?? text(entry.title),
      refs: lines(entry.source_refs),
      evidence:
        "evidence_status" in entry ? entry.evidence_status : "needs_author",
      stale:
        changed.has(id) ||
        Boolean(
          basis &&
            report?.review?.content_hash &&
            report.review.content_hash !== basis,
        ),
    }
  }
  for (const [position, entry] of replies.rows.entries()) {
    const reliable = replies.reliable(entry.id)
    const matched = reliable ? resolve(entry.reviewer_id) : undefined
    const report = matched?.review ? matched : undefined
    const reply = point(
      entry,
      reliable ? `entry:${entry.id}` : `legacy:${position}`,
      report,
    )
    if (report) report.replies.push(reply)
    else unlinked.push(reply)
  }
  const global =
    output?.global_response ??
    ((rendered.global_response ?? legacyOutput.global_response) as
      | RebuttalGlobalResponse
      | undefined)
  const shared =
    global && typeof global.response === "string"
      ? point(global, "shared")
      : undefined
  const reports = [...byId.values()]
  for (const report of reports) {
    const order = new Map(
      report.questions.map((question, index) => [question.id, index]),
    )
    const rank = (reply: RebuttalReply) =>
      order.get(reply.questions[0]?.id) ?? report.questions.length
    report.replies.sort((a, b) => rank(a) - rank(b))
    report.pending = report.questions.filter((item) => !covered.has(item.id))
    report.covered = report.questions.length - report.pending.length
  }
  const full = regionFor("rebuttal:rendered", "rebuttal_full")
  const chair = regionFor("chair:message", "chair_message")
  const submission =
    full?.content ??
    output?.text ??
    text(rendered.text ?? legacyOutput.rendered_text)
  const needsAssembly =
    output?.needs_assembly === true || rendered.needs_assembly === true
  const constraints = fields(intake.constraints)
  const legacy = Boolean(submission && !replies.rows.length && !shared)
  const initialStep: RebuttalStep =
    replies.rows.length || shared ? "replies" : legacy ? "summary" : "reports"
  return {
    source,
    reports,
    unlinked,
    unlinkedReports,
    unlinkedQuestions,
    shared,
    full,
    submission,
    chair,
    legacy,
    plain:
      (output?.output_format ??
        rendered.output_format ??
        fields(fields(context.strategy).format_plan).output_format) === "text",
    needsAssembly,
    initialStep,
    covered: covered.size,
    total: owned.size,
    paperSummary: text(intake.paper_summary),
    summary:
      text(baseline.summary) || text(analysis.summary) || text(intake.summary),
    constraints: [
      text(constraints.venue),
      typeof constraints.venue_year === "number"
        ? String(constraints.venue_year)
        : "",
      text(constraints.response_mode),
      text(constraints.output_format),
    ].filter(Boolean),
    authorIssues: [
      ...lines(intake.open_questions),
      ...lines(
        output?.open_placeholders ??
          rendered.open_placeholders ??
          legacyOutput.open_placeholders,
      ),
    ],
    findings: [
      ...lines(baseline.findings),
      ...lines(output?.findings ?? rendered.findings ?? legacyOutput.findings),
    ],
    chairText:
      chair?.content ?? workspace.chair_message ?? text(context.chair_message),
    ready: Boolean(
      output?.ready_for_submission &&
        submission &&
        !needsAssembly &&
        !shared?.stale &&
        !reports.some((report) =>
          report.replies.some((reply) => reply.stale),
        ) &&
        workspace.proposal_stage_states?.autorebuttal?.status !== "stale",
    ),
  }
}

export type RebuttalTree = ReturnType<typeof buildRebuttalTree>
