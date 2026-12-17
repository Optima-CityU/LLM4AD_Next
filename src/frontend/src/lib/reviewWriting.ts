import type { PaperRegionSnapshot, PaperReviewerResponse } from "@/client"
import type { StudioModel } from "./rebuttalFlow"
import type { FlowBranch } from "./rebuttalFlowLayout"
import type { RebuttalReport, RebuttalTree } from "./rebuttalTree"

export type ReviewDocument = {
  id: string
  report: RebuttalReport
  label: string
  ready: boolean
  current: boolean
  saved?: PaperReviewerResponse
}

export type ReviewAction =
  | "analyze"
  | "check"
  | "assemble"
  | "chair"
  | "open-chair"

/** Derive work from current documents. Reading or refreshing cannot dispatch an agent turn. */
export function reviewWriting(
  tree: RebuttalTree,
  model: StudioModel,
  snapshot: PaperRegionSnapshot | undefined,
  label: (key: string) => string,
) {
  const documents = new Map<string, ReviewDocument>()
  const analyze: string[] = []
  const branches = model.branches.map((branch): FlowBranch => {
    const report = model.reports.get(branch.id)
    if (!report?.review) return branch
    const saved = snapshot?.reviewer_responses?.[report.id]
    const id = "summary:" + report.id
    const coveredByShared = report.shared.length > 0
    const sharedConfirmed =
      !coveredByShared || model.map.get("shared")?.status === "done"
    const ready =
      (branch.children.length > 0 || coveredByShared) &&
      sharedConfirmed &&
      branch.children.every((c) => c.status === "done") &&
      report.replies.every(
        (reply) => reply.response.trim().length > 0 && !reply.unresolved.length,
      )
    const current = ready && saved?.current === true && !!saved.text.trim()
    const doc = { id, report, label: branch.title, ready, current, saved }
    documents.set(id, doc)
    if (
      (!branch.children.length && !coveredByShared) ||
      report.pending.length ||
      branch.children.some((c) => c.status === "stale")
    )
      analyze.push(report.id)
    if (!ready && !saved) return branch
    return {
      ...branch,
      children: [
        ...branch.children,
        {
          id,
          kind: "summary",
          title: label(
            current
              ? "view"
              : saved
                ? ready
                  ? "refresh"
                  : "old"
                : "assembleNode",
          ),
          code: "",
          status: current ? "done" : saved ? "stale" : "check",
        },
      ],
    }
  })
  const docs = [...documents.values()]
  const completed = docs.filter((d) => d.current).length
  const all = docs.length > 0 && completed === docs.length
  const chairCurrent =
    all && snapshot?.ac_current === true && !!tree.chairText.trim()
  const chair = tree.chairText.trim()
    ? {
        id: "chair",
        title: label(chairCurrent ? "letter" : "oldLetter"),
        stale: !chairCurrent,
      }
    : undefined
  const assembly = docs.find((d) => d.ready && !d.current)
  const check = model.replies.find(
    (p) => p.status !== "done" && p.reply?.region,
  )
  const action: ReviewAction | undefined = !docs.length
    ? undefined
    : analyze.length
      ? "analyze"
      : assembly
        ? "assemble"
        : check
          ? "check"
          : all
            ? chairCurrent
              ? "open-chair"
              : "chair"
            : undefined
  return {
    branches,
    documents,
    analyze,
    assembly,
    chair,
    all,
    completed,
    check,
    action,
  }
}
