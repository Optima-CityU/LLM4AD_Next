import type {
  PaperMetadata,
  PaperRegionSnapshot,
  PaperWorkspaceDetail,
} from "@/client"
import type {
  FlowBranch,
  FlowPoint,
} from "@/components/Paper/RebuttalFlowCanvas"
import type {
  RebuttalQuestion,
  RebuttalReply,
  RebuttalReport,
  RebuttalTree,
} from "./rebuttalTree"

export type FlowItem = FlowPoint & {
  reply?: RebuttalReply
  question?: RebuttalQuestion
  report?: RebuttalReport
}
export type StudioModel = ReturnType<typeof projectRebuttalFlow>
export type FlowText = (
  key: string,
  fields?: Record<string, string | number>,
) => string

/** Read only the active version. Never manufacture a paper title from a workspace name. */
export function activeMetadata(
  workspace: PaperWorkspaceDetail,
  snapshot?: PaperRegionSnapshot,
): PaperMetadata | undefined {
  const value =
    snapshot && "paper_metadata" in snapshot
      ? snapshot.paper_metadata
      : (workspace.rebuttal_context?.paper_metadata as
          | PaperMetadata
          | undefined)
  if (
    !value?.title ||
    !Array.isArray(value.authors) ||
    value.source_version_id !== workspace.active_source_version_id
  )
    return
  return value
}

export function mainPaperPath(
  source: RebuttalTree["source"],
  metadata?: PaperMetadata,
) {
  const paths = source?.manifest ?? []
  if (metadata && paths.includes(metadata.source_path))
    return metadata.source_path
  const candidates = paths.filter(
    (p) =>
      !/(^|\/)(?:project_context|attachments|references|supplementary|reviews|appendix|supplement|assets|figures)(?:[./_-]|$)/i.test(
        p,
      ) && /\.(?:md|markdown|tex|pdf|docx?)$/i.test(p),
  )
  return (
    candidates.find((p) => p === source?.filename) ??
    candidates.find((p) => /^(?:paper|main|manuscript)\./i.test(p)) ??
    (candidates.length === 1 ? candidates[0] : undefined)
  )
}

/** Keep draft coverage, source attribution and explicit author verification separate. */
export function projectRebuttalFlow(
  tree: RebuttalTree,
  checks: readonly string[],
  t: FlowText,
) {
  const checked = new Set(checks)
  const replies: FlowItem[] = []
  const items: FlowItem[] = []
  const reports = new Map<string, RebuttalReport>()
  const branches: FlowBranch[] = []
  const itemForReply = (
    r: RebuttalReply,
    code: string,
    report?: RebuttalReport,
  ): FlowItem => {
    const approved = !!r.region && checked.has(r.region.id)
    const item: FlowItem = {
      id: r.key,
      code,
      title: r.title || r.questions[0]?.text || r.response.slice(0, 100),
      reply: r,
      report,
      status: approved ? "done" : r.stale ? "stale" : "check",
    }
    replies.push(item)
    return item
  }
  tree.reports.forEach((r, i) => {
    const id = `report:${r.id}`
    reports.set(id, r)
    const children: FlowItem[] = []
    const code = () => `R${i + 1}.${children.length + 1}`
    for (const q of r.questions) {
      for (const reply of r.replies.filter((p) => p.questions[0] === q)) {
        children.push(itemForReply(reply, code(), r))
      }
      if (r.pending.includes(q)) {
        children.push({
          id: `pending:${q.id}`,
          code: code(),
          title: q.text,
          status: "todo",
          question: q,
          report: r,
        })
      }
    }
    for (const reply of r.replies.filter((p) => !p.questions.length))
      children.push(itemForReply(reply, code(), r))
    items.push(...children)
    const total = children.length
    branches.push({
      id,
      title: r.label === r.id ? t("reviewer", { index: i + 1 }) : r.label,
      subtitle: total
        ? t("checkedOf", {
            count: children.filter((c) => c.status === "done").length,
            total,
          })
        : r.shared.length
          ? t("shared")
          : t("unparsed"),
      children,
    })
  })
  if (tree.shared) {
    const shared = itemForReply(tree.shared, t("shared"))
    items.push(shared)
    branches.push({
      id: "shared-group",
      title: t("shared"),
      subtitle: t("across"),
      children: [shared],
    })
  }
  const done = replies.filter((x) => x.status === "done").length
  const pending = items.filter((x) => x.question)
  const unlinked =
    tree.unlinked.length +
    tree.unlinkedQuestions.length +
    tree.unlinkedReports.length
  // Navigation reflects published work. Incomplete neighbors never block a point.
  const groups = [
    { key: "reports", ids: [...reports.keys()] },
    {
      key: "unparsed",
      ids: [...reports]
        .filter(([, r]) => r.review && !r.questions.length && !r.replies.length)
        .map(([id]) => id),
    },
    ...(["todo", "stale", "check", "done"] as const).map((key) => ({
      key,
      ids: items.filter((i) => i.status === key).map((i) => i.id),
    })),
  ].filter((g) => g.ids.length)
  const first = items[0]?.id ?? branches[0]?.id ?? "paper"
  const map = new Map(items.map((x) => [x.id, x]))
  const resolve = (id: string) => {
    if (id.startsWith("pending:") && !map.has(id)) {
      const replacement = replies.find((r) =>
        r.reply?.questions.some((q) => `pending:${q.id}` === id),
      )
      if (replacement) return replacement.id
    }
    if (id === "shared-group" && tree.shared) return "shared"
    if (id === "paper" || reports.has(id) || map.has(id)) return id
    return first
  }
  return {
    branches,
    reports,
    items,
    replies,
    map,
    pending,
    unlinked,
    done,
    first,
    groups,
    resolve,
  }
}
