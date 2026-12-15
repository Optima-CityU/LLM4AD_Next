import { useMemo } from "react"
import { revisionFileUrl } from "@/components/Paper/history/historyApi"
import type { ReviewTemplate } from "@/components/Paper/RebuttalEditing"
import type { PaperServices } from "@/hooks/paperServices"
import { projectRebuttalFlow } from "@/lib/rebuttalFlow"
import { buildRebuttalTree } from "@/lib/rebuttalTree"
import { owner, type PointId, type RebuttalData } from "./rebuttalData"
import { type Exercise, revise } from "./rebuttalExercise"
import {
  draftReplies,
  graphNode,
  manuscriptPath,
  pointForRegion,
  projectExercise,
  regionId,
} from "./rebuttalExerciseWorkspace"
import { useDemoAnnotations } from "./useDemoAnnotations"
import type { DemoSession } from "./useDemoSession"

function requireCurrent(valid: unknown): asserts valid {
  if (!valid)
    throw Object.assign(new Error("The active example has changed."), {
      status: 409,
    })
}

/** Serve only the active example through the same boundaries as the manuscript workbench. */
export function useExerciseSources(
  demo: DemoSession<Exercise>,
  data: RebuttalData,
  closeDiscussion: () => void,
) {
  const { zh, state, workspaceId, busy, results } = demo
  const writing =
    busy && state.phase === "ready" && demo.pendingTurn?.artifact === "B.2"
  const count = writing
    ? Math.min(data.points.length, Math.floor(demo.progress * 9))
    : undefined
  const { workspace, snapshot, source, text, originals } = useMemo(
    () =>
      projectExercise(
        data,
        writing ? draftReplies(state) : state,
        workspaceId,
        count,
        results,
      ),
    [data, state, workspaceId, count, writing, results],
  )
  const { tree, model } = useMemo(() => {
    const tree = buildRebuttalTree(workspace, snapshot.regions)
    const model = projectRebuttalFlow(
      tree,
      snapshot.checked_region_ids ?? [],
      (key) => key,
    )
    return { tree, model }
  }, [workspace, snapshot])
  const pointLabel = (id: PointId) =>
    model.map.get(graphNode(id))?.code ?? data.reviewer(owner(id))
  const template: ReviewTemplate = {
    draft: {
      label: data.reviewer("B"),
      title: data.reviewTitle("B"),
      content: data.report("B"),
    },
    restoreLabel: zh ? "重新填入示例" : "Restore sample",
    hint: zh
      ? "请保留审稿人 B 的标识和三条原始问题，便于核对引文。"
      : "Keep reviewer B’s label and the three original questions for citation matching.",
    valid: (draft) =>
      draft.label.trim() === data.reviewer("B") &&
      draft.content.length <= 20000 &&
      draft.title.length <= 200 &&
      data
        .branch("B")
        .every((p) => draft.content.split(p.question).length === 2),
  }
  const annotations = useDemoAnnotations({
    workspaceId,
    scope: `${demo.notesKey}replies`,
    zh,
    regions: snapshot.regions,
    edits: Object.fromEntries(
      data.points.map((p) => [regionId(p.id), p.edits]),
    ),
    onPropose: (batch) => {
      const point = pointForRegion(batch.items[0]?.region_id)
      requireCurrent(point && !busy)
      const label = pointLabel(point)
      closeDiscussion()
      return new Promise<boolean>((settle) =>
        demo.act(
          {},
          {
            user: zh
              ? `请根据批注提出 ${label} 的修改建议。`
              : `Suggest changes to ${label} using my comments.`,
            tools: zh
              ? ["匹配原句与批注", "生成逐段对照"]
              : ["Match comments to passages", "Prepare side-by-side edits"],
            answer: zh
              ? `已生成 ${batch.items.length} 处候选修改。打开讨论查看差异，只有你勾选并采用的内容才会写入回复。`
              : `Prepared ${batch.items.length} suggested edits. Reopen the discussion to compare them. Only changes you choose and apply will update the reply.`,
            artifact: point,
          },
          settle,
        ),
      )
    },
    onApply: (id, accepted) => {
      const point = pointForRegion(id)
      requireCurrent(point && state.phase === "draft")
      if (busy) demo.finish()
      demo.act({
        ...revise(state, { kind: "edit", id: point, accepted }),
        notesSeen: state.notesSeen || point === "B.2",
      })
    },
  })
  const batches = [...(snapshot.batches ?? []), ...annotations.batches]
  const papers: Partial<PaperServices["papers"]> = {
    getWorkspace: async (args) => {
      requireCurrent(args.workspaceId === workspaceId)
      return workspace
    },
    getSourceFile: async ({ sourceVersionId, path }) => {
      requireCurrent(sourceVersionId === source.id && path === manuscriptPath)
      return { source_version_id: source.id, path, content: text }
    },
    getReviewerFeedback: async ({ reviewId }) => {
      const original = originals.get(reviewId)
      requireCurrent(original)
      return { review_id: reviewId, content: original.content }
    },
    attachReviewerFeedback: async ({ sourceVersionId, requestBody: body }) => {
      const review = { title: body.title ?? "", content: body.content }
      requireCurrent(
        !busy &&
          state.phase === "intake" &&
          sourceVersionId === source.id &&
          template.valid({ ...review, label: body.reviewer_label ?? "" }),
      )
      const next: Exercise = { ...state, review, phase: "ready", selected: "B" }
      const saved = projectExercise(
        data,
        next,
        workspaceId,
      ).workspace.reviews?.find((r) => r.id === "B")
      requireCurrent(saved)
      demo.act(next)
      return saved
    },
  }
  const regions: Partial<PaperServices["regions"]> = {
    ...annotations.regions,
    getReviewSource: async (args) => {
      const original = originals.get(args.reviewId)
      requireCurrent(
        args.workspaceId === workspaceId &&
          original &&
          original.revision === args.version,
      )
      return original.content
    },
    setReplyCheck: async ({ workspaceId: requested, requestBody: body }) => {
      const id = pointForRegion(body.region_id)
      const current = snapshot.regions.find((r) => r.id === body.region_id)
      requireCurrent(
        !busy &&
          requested === workspaceId &&
          id &&
          state.phase === "draft" &&
          current?.revision === body.base_revision,
      )
      if (state.checked.includes(id) === body.checked)
        return { ...snapshot, batches }
      const next = revise(state, { kind: "check", id })
      demo.act(next)
      return {
        ...projectExercise(data, next, workspaceId).snapshot,
        batches,
      }
    },
    rejectAnnotationBatch: async (args) => {
      const receipt = await annotations.regions.rejectAnnotationBatch(args)
      if (receipt.items.some((item) => item.region_id === regionId("B.2")))
        demo.change({ notesSeen: true })
      return receipt
    },
  }

  const fetch: PaperServices["fetch"] = async (url, init) => {
    const download = revisionFileUrl(
      workspaceId,
      `source:${source.id}`,
      `source/${manuscriptPath}`,
      true,
    )
    if ((init?.method ?? "GET") === "GET" && url === download) {
      return new Response(text, {
        headers: { "Content-Type": "text/markdown;charset=utf-8" },
      })
    }
    const root = `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${encodeURIComponent(workspaceId)}/regions/`
    const region = snapshot.regions.find(
      (r) => url === root + encodeURIComponent(r.id),
    )
    const id = region && pointForRegion(region.id)
    if (
      !region ||
      !id ||
      init?.method !== "PATCH" ||
      typeof init.body !== "string"
    )
      return new Response(null, { status: 404 })
    const body = JSON.parse(init.body)
    if (
      busy ||
      state.phase !== "draft" ||
      body.base_revision !== region.revision
    )
      return new Response(null, { status: 409 })
    if (
      typeof body.content !== "string" ||
      !body.content.trim() ||
      body.content.length > 50000
    )
      return new Response(null, { status: 422 })
    if (body.content.trim() !== region.content)
      demo.act(revise(state, { kind: "write", id, content: body.content }))
    return new Response(null, { status: 204 })
  }
  return {
    workspace,
    source,
    template,
    papers,
    regions,
    fetch,
    snapshot: { ...snapshot, batches },
    tree,
    model,
    pointLabel,
    proposed: annotations.batches.some(
      (batch) =>
        batch.state === "candidate" &&
        batch.items.some((item) => item.region_id === regionId("B.2")),
    ),
  }
}
