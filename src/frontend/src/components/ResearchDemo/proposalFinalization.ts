import type {
  PaperFinalization,
  PaperSourceVersionResponse,
  PaperWorkspaceDetail,
  ResolvedTemplate,
  TemplateItem,
} from "@/client"
import type { ChapterReviewProps } from "@/components/Paper/ProposalChapterReview"
import type { ProposalTemplateView } from "@/components/Paper/ProposalTemplateChooser"
import { proposalData, proposalPdf } from "./proposalData.ts"
import type { Exercise } from "./proposalExercise"
import { proposalSourceHash } from "./proposalExerciseData.ts"

type Layout = NonNullable<Exercise["template"]>

function template(zh: boolean, state: Exercise, id: Layout): TemplateItem {
  const reading = id === "reading"
  return {
    id,
    name: reading
      ? zh
        ? "单栏阅读"
        : "Reading copy"
      : zh
        ? "申请表格"
        : "Application form",
    description: reading
      ? zh
        ? "单栏正文，青绿色章节标题，方便通读。"
        : "One column with teal headings for continuous reading."
      : zh
        ? "蓝色分栏表格，左侧编号，右侧正文。"
        : "A ruled form with numbered labels beside each section.",
    version: "1",
    category: "proposal",
    is_default: reading,
    // Card thumbnails illustrate typography. Open samples always use the current draft.
    sample_image_url: proposalPdf(zh, "time", [], id).replace(".pdf", ".webp"),
    sample_pdf_url: proposalPdf(zh, state.priority, state.applied, id),
    upstream_url: "",
    upstream_revision: "",
    discovery_url: "",
    license: "",
    attribution: "OpenAIR demo",
    style_paths: [],
  }
}

/** Reconstruct only the immutable result that belongs to this saved manuscript. */
export function proposalFinalization(
  zh: boolean,
  state: Exercise,
  workspace: PaperWorkspaceDetail,
  source: PaperSourceVersionResponse,
  review: ChapterReviewProps,
) {
  const items = [template(zh, state, "reading"), template(zh, state, "formal")]
  const selected = items.find((item) => item.id === state.template)
  const current = selected ?? items[0]
  const resolved: ResolvedTemplate = {
    id: current.id,
    name: current.name,
    version: current.version,
    parameters: { title: workspace.title, layout_language: zh ? "zh" : "en" },
    config_path: selected ? "proposal-layout.json" : null,
    customized: false,
  }
  const sourceIdentity = {
    sourceVersionId: source.id,
    sourceHash: source.content_hash,
  }
  const templates: ProposalTemplateView = {
    workspaceId: workspace.id,
    sourceIdentity,
    configIdentity: JSON.stringify([sourceIdentity, state.template]),
    resolved,
    legacy: false,
    items,
    selected: selected && { ...selected, customized: false },
    selectedId: selected?.id ?? "",
    selection: selected
      ? {
          schemaVersion: 1,
          templateId: selected.id,
          templateVersion: selected.version,
          parameters: resolved.parameters ?? {},
        }
      : null,
    apply: { isPending: false, data: undefined },
    loading: false,
    failed: false,
    retry: () => {},
  }
  const { title, chapters } = proposalData(zh, state.priority, state.applied)
  const entryPaths = chapters.map((ch) => ch.path)
  const revision = { ...sourceIdentity, entryPaths }
  const complete =
    workspace.mode === "proposal" &&
    workspace.id === source.workspace_id &&
    workspace.active_source_version_id === source.id &&
    workspace.title === title &&
    source.content_hash ===
      proposalSourceHash(zh, state.priority, 3, state.applied) &&
    review.chapters.length === chapters.length &&
    chapters.every(({ id, path, title }, i) => {
      const ch = review.chapters[i]
      return (
        ch.id === id &&
        ch.path === path &&
        ch.title === title &&
        ch.has_content &&
        source.manifest.includes(path)
      )
    })
  const reviewed =
    complete &&
    state.reviewed.length === chapters.length &&
    entryPaths.every((path) => review.reviewStatus[path] === true)
  const ready =
    reviewed && selected && state.proof !== "none" && state.proof !== "stale"
  const confirmed = Boolean(
    ready && (state.proof === "approved" || state.proof === "downloaded"),
  )
  const buildId = [
    source.id,
    source.content_hash,
    selected?.sample_pdf_url,
  ].join(":")
  const snapshot: PaperFinalization = {
    workspace_id: workspace.id,
    source_version_id: source.id,
    source_hash: source.content_hash,
    entry_paths: entryPaths,
    chapters: chapters.map(({ id, title, path }) => ({
      id,
      title,
      path,
      has_content: complete,
      content_hash: `${source.content_hash}:${path}`,
      reviewed: complete && review.reviewStatus[path] === true,
    })),
    resolved_template: resolved,
    template_selected: Boolean(selected),
    confirmed,
    result: ready
      ? {
          status: "ready",
          source_version_id: source.id,
          source_hash: source.content_hash,
          entry_path: entryPaths[0],
          entry_paths: entryPaths,
          pdf_url: selected.sample_pdf_url,
          resolved_template: resolved,
          template_id: selected.id,
          template_name: selected.name,
          template_version: selected.version,
          build_id: buildId,
          expected_build_id: buildId,
          is_current_build: true,
          validation: {
            status: "passed",
            page_count: 2,
            checked_pages: 2,
            checks: [],
          },
          confirmation_required: true,
          confirmed,
        }
      : null,
  }
  return { snapshot, templates, revision, complete, reviewed }
}
