import type {
  PaperAnnotationBatch,
  PaperCitationMatch,
  PaperMetadata,
  PaperRegion,
  PaperReviewerResponse,
  PaperReviewResponse,
  RebuttalEntry,
} from "@/client"
import { demoSnapshot, demoWorkspace } from "./demoData.ts"
import {
  owner,
  type PointId,
  pointIds,
  type RebuttalData,
  type Reviewer,
  type ReviewPoint,
  reviewers,
  type Stance,
} from "./rebuttalData.ts"
import {
  allCurrent,
  completed,
  draft,
  type Exercise,
  initial,
  response,
  type Selection,
  selections,
} from "./rebuttalExercise.ts"

export const manuscriptPath = "manuscript.md"
const entryId = (id: PointId) => id.replace(".", "-")
export const regionId = (id: PointId) => `rebuttal:${entryId(id)}:response`
export const pointForRegion = (id: string) =>
  pointIds.find((point) => regionId(point) === id)

export function graphNode(id: Selection) {
  if (id === "ac") return "chair"
  if (id === "paper" || id.startsWith("summary:")) return id
  if (id.length === 1) return `report:${id}`
  return `entry:${id.replace(".", "-")}`
}

export function requestNode(id: Selection, visit: number) {
  return {
    id: graphNode(id),
    key: visit * selections.length + selections.indexOf(id),
  }
}

export function selectedNode(node: string) {
  return selections.find((id) => graphNode(id) === node)
}

/** Stable local tokens allow the same native optimistic guards to run after a reload. */
function revision(text: string) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i++)
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  return `local-${text.length}-${(hash >>> 0).toString(36)}`
}

function manuscript(data: RebuttalData) {
  const paragraphs = [`# ${data.title}`, data.abstract]
  let section = ""
  for (const point of data.points) {
    if (section !== point.section) {
      section = point.section
      paragraphs.push(`## ${section}`)
      if (section === data.table) paragraphs.push(data.comparisonTable)
    }
    paragraphs.push(point.evidence)
  }
  return paragraphs.join("\n\n")
}

function cite(
  sourceText: string,
  ref: Omit<
    PaperCitationMatch,
    "start" | "end" | "before" | "after" | "status"
  >,
): PaperCitationMatch {
  const start = sourceText.indexOf(ref.quote)
  const end = start + ref.quote.length
  if (start < 0 || start !== sourceText.lastIndexOf(ref.quote))
    return {
      ...ref,
      status: start < 0 ? "missing" : "ambiguous",
      before: "",
      after: "",
    }
  return {
    ...ref,
    start,
    end,
    // Each excerpt is a complete paragraph. Adjacent rows may contain raw table syntax.
    before: "",
    after: "",
    status: "located",
  }
}

const toneByLevel = {
  careful: "low",
  balanced: "med",
  assertive: "high",
} as const
export function draftReplies(state: Exercise): Exercise {
  const tone: Stance = toneByLevel[state.stance ?? "balanced"]
  return {
    ...state,
    phase: "draft",
    selected: "B.2",
    tone: Object.fromEntries(pointIds.map((id) => [id, tone])),
  }
}

/** Seed only the reader's history. No writable annotation request owns this receipt. */
function exampleReceipt(
  data: RebuttalData,
  point: ReviewPoint,
  createdAt: string,
): PaperAnnotationBatch {
  const before = draft(data, initial, point).body
  const id = `sample-${entryId(point.id)}`
  const items = point.edits.map(({ quote, note, replacement }, index) => {
    const start = before.indexOf(quote)
    return {
      id: `${id}-${index}`,
      title: point.title,
      region_id: regionId(point.id),
      base_revision: revision(before),
      selection: { start, end: start + quote.length, original_text: quote },
      instruction: note,
      original_text: quote,
      replacement_text: replacement,
    }
  })
  return {
    id,
    state: "applied",
    created_at: createdAt,
    instruction: "",
    prompt: "",
    items,
    applied_annotation_ids: items.map((item) => item.id),
  }
}

/** Project actual generated client records. Quotes and highlights share the exact same source bytes. */
export function projectExercise(
  data: RebuttalData,
  state: Exercise,
  workspaceId: string,
  count = state.phase === "draft" ? pointIds.length : 0,
  results = false,
) {
  const workspace = demoWorkspace("manuscript", workspaceId, data.title, [
    manuscriptPath,
  ])
  const source = workspace.source_versions?.[0]
  if (!source) throw new Error("Missing sample manuscript")
  const text = manuscript(data)
  source.content_size = new TextEncoder().encode(text).length
  source.content_hash = revision(text)
  const metadata: PaperMetadata = {
    title: data.title,
    abstract: data.abstract,
    authors: [],
    origin: "author",
    source_path: manuscriptPath,
    source_version_id: source.id,
    revision: source.content_hash,
  }
  const regions: PaperRegion[] = []
  const batches: PaperAnnotationBatch[] = []
  const citations: PaperCitationMatch[] = []
  const documents: Record<string, PaperReviewerResponse> = {}
  const reports: PaperReviewResponse[] = []
  const originals = new Map<string, PaperRegion>()
  const position = (id: Reviewer | "ac") =>
    data.position[state.letterStance?.[id] ?? "balanced"]
  for (const id of reviewers) {
    if (id === "B" && state.phase === "intake") continue
    const custom = id === "B" ? state.review : null
    const content = custom?.content ?? data.report(id)
    const version = revision(content)
    const title = custom?.title ?? data.reviewTitle(id)
    reports.push({
      id,
      source_version_id: source.id,
      source_system: "manual",
      reviewer_label: data.reviewer(id),
      title,
      object_key: "",
      content_hash: version,
      revision: version,
      baseline_dimensions: [],
      created_time: workspace.created_time,
    })
    const original: PaperRegion = {
      id: `review:${id}`,
      review_id: id,
      kind: "review_original",
      content,
      title,
      revision: version,
      source_refs: [{ status: "current", review_id: id, version }],
    }
    originals.set(id, original)
    regions.push(original)
    const letter = response(data, state, id)
    if (letter) {
      const opening = [data.salutation(id), position(id)]
        .filter(Boolean)
        .join("\n\n")
      const text = `${opening}\n\n${letter}`
      documents[id] = {
        opening,
        text,
        revision: revision(text),
        current: true,
      }
    }
  }
  workspace.reviews = reports
  const entries: RebuttalEntry[] = []
  const concerns: {
    id: string
    reviewer_id: Reviewer
    concern: string
    label: "Q"
  }[] = []
  for (const point of data.points.slice(0, count)) {
    const id = entryId(point.id)
    const reviewer = owner(point.id)
    const review = originals.get(reviewer)
    if (!review) continue
    const concern = `q-${id}`
    concerns.push({
      id: concern,
      reviewer_id: reviewer,
      concern: point.question,
      label: "Q",
    })
    const { body, applied } = draft(data, state, point)
    if (
      results &&
      !state.manual?.[point.id] &&
      body === draft(data, completed, point).body
    )
      batches.push(exampleReceipt(data, point, workspace.created_time))
    const title = point.title
    entries.push({
      id,
      reviewer_id: reviewer,
      title,
      label: "Q",
      concern_ids: [concern],
      response: body,
      evidence_status: "source_grounded",
    })
    regions.push({
      id: regionId(point.id),
      kind: "rebuttal_entry",
      title,
      review_id: reviewer,
      content: body,
      revision: revision(body),
    })
    const claim = (index: 0 | 1) => {
      const edit = point.edits[index]
      const sentence = applied.includes(index) ? edit.replacement : edit.quote
      return body.includes(sentence) ? sentence : ""
    }
    citations.push(
      cite(text, {
        id: `paper-${id}`,
        target_id: `entry:${id}`,
        source: "paper",
        path: manuscriptPath,
        review_id: "",
        version: source.id,
        quote: point.evidence,
        claim: claim(0),
        section: point.section,
      }),
      cite(review.content, {
        id: `review-${id}`,
        target_id: `entry:${id}`,
        source: "review",
        path: "",
        review_id: reviewer,
        version: review.revision,
        quote: point.question,
        claim: claim(1),
        section: review.title,
      }),
    )
  }
  if (allCurrent(state)) {
    workspace.rebuttal_output = {
      output_format: "markdown",
      text: reviewers.map((id) => documents[id].text).join("\n\n---\n\n"),
      ready_for_submission: false,
    }
  }
  if (state.chair) {
    const intro = position("ac")
    const chair = intro
      ? data.chair.replace("\n\n", `\n\n${intro}\n\n`)
      : data.chair
    workspace.chair_message = chair
    regions.push({
      id: "chair:message",
      kind: "chair_message",
      title: data.stages[4],
      content: chair,
      revision: revision(chair),
    })
  }
  workspace.rebuttal_context = {
    paper_metadata: metadata,
    analysis: { concerns },
    reviewer_responses: documents,
  }
  workspace.rebuttal_entries = entries
  const snapshot = demoSnapshot(workspace, regions, {
    batches,
    paper_metadata: metadata,
    citations,
    checked_region_ids: state.checked.map(regionId),
    reviewer_responses: documents,
    ac_current: state.chair ? true : null,
  })
  return { workspace, snapshot, source, text, originals }
}
