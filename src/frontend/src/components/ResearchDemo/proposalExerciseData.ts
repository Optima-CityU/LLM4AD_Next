import type { PaperRegion, PaperSourceVersionResponse } from "@/client"
import { deriveProposalGuidance } from "../../lib/proposalGuidance.ts"
import {
  PROPOSAL_WRITING_LOG_PATH,
  type ProposalWritingEvent,
} from "../../lib/proposalWritingLog.ts"
import { demoWorkspace } from "./demoData.ts"
import type { DemoRevision } from "./demoHistory"
import { proposalData } from "./proposalData.ts"
import { chapterId, type Exercise } from "./proposalExercise.ts"
import { exerciseText } from "./proposalExerciseText.ts"

/** The saved manuscript stays identical when the author opens finalization or changes layout. */
export function proposalSourceHash(
  zh: boolean,
  priority: Exercise["priority"],
  step: number,
  accepted: readonly number[],
) {
  return [zh ? "zh" : "en", priority, Math.min(step, 3), ...accepted].join("-")
}

/** Build the same saved phase, ledger and chapter inputs consumed by the live rail. */
export function proposalStudy(
  state: Exercise,
  zh: boolean,
  workspaceId: string,
) {
  const { priority, step, applied, separate } = state
  const { t, objective, comparison, finding } = exerciseText(zh, state)
  const data = proposalData(zh, priority, applied)
  const { title, edits } = data
  const phase = [0, 1, 3, 4, 6][step]
  const outline = data.chapters.filter(
    ({ id }) =>
      step >= 3 ||
      (step > 0 && ["S1", "S2", "S3", "S4"].includes(id)) ||
      (step === 2 && id === "S6"),
  )
  const chapters = outline.map(({ id, title, path }) => ({
    id: chapterId.parse(id),
    title,
    path,
    status: null,
    has_content: true,
  }))
  const options = [
    t(
      "减少超时，里程增幅不超过 3%",
      "Reduce lateness with up to 3% more distance",
    ),
    t(
      "缩短里程，超时率不得增加",
      "Shorten routes without raising the late rate",
    ),
  ]
  const direction = {
    status: "awaiting_author",
    options,
    questions: [
      t(
        "晚高峰临时加单，先保准时还是先省里程？",
        "A new order arrives during the evening peak. Which should take priority?",
      ),
    ],
  }
  const reviews = Object.fromEntries(
    Array.from({ length: phase }, (_, i) => [i, { status: "approved" }]),
  )
  if (
    step === 4 &&
    (state.proof === "approved" || state.proof === "downloaded")
  )
    reviews[6] = { status: "approved" }
  const stateText = JSON.stringify({
    current_phase: phase,
    project_info: { topic: title },
    phase_reviews:
      step === 0 && (state.started || state.chosen)
        ? { 0: direction }
        : reviews,
  })
  const events: ProposalWritingEvent[] = [
    {
      id: "evidence",
      phase: "1",
      kind: "checkpoint",
      title: t("晚高峰订单回放", "Evening order replay"),
      summary: objective,
      affectedChapters: ["S2", "S4"],
      evidence: data.chapters[3].body.split("\n\n"),
    },
    {
      id: "design",
      phase: "3",
      kind: "checkpoint",
      title: t("配对回放实验方案", "Paired replay design"),
      summary: finding,
      affectedChapters: ["S6"],
      evidence: [
        comparison,
        t(
          "里程 120.0 → 121.2 km，仅限晚高峰。",
          "Distance rose from 120.0 to 121.2 km during the evening peak only.",
        ),
      ],
    },
    {
      id: "draft",
      phase: "4",
      kind: "checkpoint",
      title: t("九章初稿", "Nine-chapter draft"),
      summary: objective,
      affectedChapters: ["S6", "S7"],
    },
  ]
  const logText = JSON.stringify({
    schemaVersion: 1,
    entries: events.slice(0, step),
  })
  const references = [
    data.chapters[3].body,
    t(
      "### 回放记录 [1] · 晚高峰预演 A",
      "### Dispatch log [1] · Evening pilot A",
    ),
    t(
      "| 指标 | 基线 | 动态调度 |\n| --- | ---: | ---: |\n| 超时率 | 12.5% | 10.0% |\n| 车队里程 | 120.0 km | 121.2 km |",
      "| Measure | Baseline | Dynamic |\n| --- | ---: | ---: |\n| Late rate | 12.5% | 10.0% |\n| Fleet distance | 120.0 km | 121.2 km |",
    ),
    t(
      "[2] 基线选择满足车辆容量限制且新增里程最短的插入位置。",
      "[2] The baseline chooses the shortest insertion that respects vehicle capacity.",
    ),
    t(
      "[3] 车辆当前行驶路段不变，只调整后续站点。",
      "[3] Each vehicle completes its current leg. Only future stops may be reordered.",
    ),
  ].join("\n\n")
  const workspace = demoWorkspace(
    "proposal",
    workspaceId,
    title,
    chapters.map((ch) => ch.path),
    {
      proposal_chapters: chapters,
      proposal_entry_path: chapters[0]?.path ?? null,
      description: t(
        "示例项目 · 晚高峰配送回放，全部数据为虚构。",
        "Sample project · Evening deliveries with fictional replay data.",
      ),
    },
  )
  // Each approval batch creates one source version, even when both passages change.
  const stages: number[][] = [[]]
  if (step >= 3 && applied.length) {
    if (separate) stages.push(applied.slice(0, 1))
    stages.push(applied)
  }
  const versions: DemoRevision[] = []
  for (const [index, accepted] of stages.entries()) {
    const draft = proposalData(zh, priority, accepted)
    const files: Record<string, string> = {}
    for (const chapter of draft.chapters) {
      if (chapters.some((c) => c.path === chapter.path))
        files[chapter.path] =
          step === 1 && chapter.id === "S4" ? references : chapter.body
    }
    if (step > 0) files[PROPOSAL_WRITING_LOG_PATH] = logText
    const signature = proposalSourceHash(zh, priority, step, accepted)
    const source: PaperSourceVersionResponse = {
      id: `${workspaceId}-${signature}-v${index + 1}`,
      workspace_id: workspaceId,
      version: index + 1,
      source_kind: "source_bundle",
      filename: title,
      object_key: "",
      content_hash: signature,
      manifest: Object.keys(files),
      content_size: new TextEncoder().encode(Object.values(files).join(""))
        .byteLength,
      parent_version_id: versions[index - 1]?.source.id ?? null,
      change_summary:
        index === 0
          ? title
          : t("研究方法 · ", "Methods · ") +
            accepted
              .slice(stages[index - 1].length)
              .map((i) =>
                i === 0
                  ? t("基线选择", "Baseline choice")
                  : t("消融实验", "Ablation"),
              )
              .join(" / "),
      created_time: `2026-03-14T10:${String(index * 10).padStart(2, "0")}:00Z`,
    }
    versions.push({ source, files })
  }
  const { source: activeSource, files } = versions[versions.length - 1]
  workspace.source_versions = versions.map((v) => v.source)
  workspace.active_source_version_id = activeSource.id
  workspace.updated_time = activeSource.created_time
  const regions: PaperRegion[] = chapters.map(({ path }) => ({
    id: `proposal:${path}`,
    kind: "proposal_section",
    title: path,
    content: files[path],
    revision: `${activeSource.content_hash}:${path}`,
  }))
  const guidance = deriveProposalGuidance({
    stateText,
    logText,
    chapters,
    manifest: activeSource.manifest,
    hasStarted: state.started,
  })
  return {
    workspace,
    activeSource,
    versions,
    regions,
    chapters,
    guidance,
    options,
    edits,
  }
}
