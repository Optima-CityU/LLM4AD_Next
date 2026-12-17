import { useMemo, useRef, useState } from "react"

import PaperVersionHistory from "@/components/Paper/PaperVersionHistory"
import type { ChapterReviewProps } from "@/components/Paper/ProposalChapterReview"
import ProposalFileDialog from "@/components/Paper/ProposalFileDialog"
import ProposalFilesWorkspace from "@/components/Paper/ProposalFilesWorkspace"
import {
  ProposalGuidancePanel,
  ProposalRoadmap,
} from "@/components/Paper/ProposalGuidancePanel"
import ProposalStartExperience from "@/components/Paper/ProposalStartExperience"
import { PaperDataProvider, type PaperServices } from "@/hooks/paperServices"
import DemoWorkspace, { type DemoHighlight } from "./DemoWorkspace"
import { demoSnapshot } from "./demoData"
import { demoHistory } from "./demoHistory"
import { useProposalDemoFinalization } from "./ProposalDemoFinalization"
import {
  changeReview,
  completed,
  type Exercise,
  initial,
  jumpTo,
  proposalSchema,
  revise,
} from "./proposalExercise"
import { proposalStudy } from "./proposalExerciseData"
import { useProposalGuide } from "./proposalExerciseGuide"
import { exerciseText } from "./proposalExerciseText"
import { useDemoAnnotations } from "./useDemoAnnotations"
import {
  type DemoPageProps,
  type DemoTurn,
  useDemoSession,
} from "./useDemoSession"

const noop = () => {}
const unavailable = async () => {}

export default function ProposalDemo({ results, userKey }: DemoPageProps) {
  const demo = useDemoSession<Exercise>({
    kind: "proposal",
    results,
    userKey,
    initial,
    completed,
    schema: proposalSchema,
  })
  const { state, zh, busy, workspaceId } = demo
  const { step, priority, proof } = state
  const copy = exerciseText(zh, state)
  const { t, turns } = copy
  const {
    workspace,
    chapters,
    activeSource,
    guidance,
    regions,
    versions,
    edits,
    options,
  } = useMemo(
    () => proposalStudy(state, zh, workspaceId),
    [state, zh, workspaceId],
  )
  const [file, setFile] = useState<string>()
  const [history, setHistory] = useState(false)
  const origin = useRef<HTMLElement | null>(null)
  const reader = chapters.find((c) => c.path === file)
  const methods = chapters.find((c) => c.id === "S7")
  const revision = activeSource.version
  const approved = proof === "approved" || proof === "downloaded"
  const ready = step >= 3 && (proof === "ready" || approved)
  const stages = zh
    ? ["研究方向", "证据", "方案", "初稿", "定稿核对"]
    : ["Direction", "Evidence", "Plan", "Draft", "Review"]

  function rememberFocus() {
    if (document.activeElement instanceof HTMLElement)
      origin.current = document.activeElement
  }
  function restoreFocus() {
    const target = origin.current?.isConnected
      ? origin.current
      : document.querySelector<HTMLElement>(
          "[data-paper-files-trigger], [data-proposal-advance], [data-proposal-history]",
        )
    target?.focus({ preventScroll: true })
  }
  function openChapter(path: string) {
    const chapter = chapters.find((c) => c.path === path)
    if (!chapter || busy) return
    if (!reader) rememberFocus()
    demo.change({
      chapter: chapter.id,
      ...(chapter.id === "S4" ? { evidence: 1 } : {}),
    })
    setFile(path)
  }
  function openHistory() {
    if (busy) return
    rememberFocus()
    setHistory(true)
  }
  const chapterReview: ChapterReviewProps = {
    chapters,
    reviewStatus: Object.fromEntries(
      chapters.map((c) => [c.path, state.reviewed.includes(c.id)]),
    ),
    reviewPending: busy,
    onReviewChapter: async (path, checked) => {
      const chapter = chapters.find((c) => c.path === path)
      if (chapter && state.reviewed.includes(chapter.id) !== checked)
        demo.act(changeReview(state, chapter.id, checked))
    },
  }
  const finalization = useProposalDemoFinalization({
    demo,
    workspace,
    activeSource,
    chapterReview,
    onOpenChapter: openChapter,
    onOpenHistory: openHistory,
    onRestoreFocus: restoreFocus,
  })
  const annotations = useDemoAnnotations({
    scope: `${demo.notesKey}${priority}:S7`,
    workspaceId,
    regions,
    zh,
    edits: methods ? { [`proposal:${methods.path}`]: edits } : {},
    onApply: (id, accepted) => {
      if (!methods || id !== `proposal:${methods.path}`) return
      setFile(undefined)
      demo.act(revise(state, accepted))
    },
  })
  const guide = useProposalGuide({
    workspaceId,
    state,
    zh,
    history,
    reader,
    revision: regions.find((r) => r.title === reader?.path)?.revision,
    edits,
    hasCandidate: annotations.batches.some(
      (item) => item.state === "candidate",
    ),
  })
  const papers: Partial<PaperServices["papers"]> = {
    getWorkspace: async ({ workspaceId: id }) => {
      if (id !== workspaceId) throw new Error("Unknown sample workspace")
      return workspace
    },
    getSourceFile: async ({ sourceVersionId, path }) => {
      const saved = versions.find((v) => v.source.id === sourceVersionId)
      if (!saved?.source.manifest.includes(path))
        throw new Error("Unknown sample file")
      return {
        source_version_id: sourceVersionId,
        path,
        content: saved.files[path],
      }
    },
  }
  const intake = step === 0 && !state.started && !state.chosen
  function ask(prompt: string) {
    if (busy) return
    if (step === 0) {
      const option = options.findIndex((label) => prompt.includes(label))
      if (option >= 0) {
        const choice = option === 1 ? "distance" : "time"
        demo.act({
          ...(choice === priority ? {} : initial),
          started: true,
          chosen: true,
          priority: choice,
        })
      } else
        demo.act(
          {},
          {
            user: prompt,
            answer: t(
              "先保准时可以接受小幅绕行，先省里程则必须保证超时率不升高。请选一个作为主要目标。",
              "For punctuality, allow a small detour. For mileage savings, require no increase in the late rate. Choose the primary goal.",
            ),
          },
        )
    } else if (step === 1) demo.act(jumpTo(2), turns.verify)
    else if (step === 2) demo.act(jumpTo(3), turns.draft)
    else if (step === 3)
      demo.act(
        {},
        {
          user: prompt,
          tools: [t("对照研究目标和方法", "Compare objectives and methods")],
          answer:
            state.applied.length === 2
              ? t(
                  "两处方法说明都已补充，可以对照旧版再核对全文。",
                  "Both method clarifications are in place. Compare the revisions before reviewing the manuscript.",
                )
              : t(
                  "第 7 章需要说明基线选择和消融实验。请核对这两段。",
                  "In chapter 7, check the justification for the baseline and the description of the ablation.",
                ),
          artifact: "S7",
        },
      )
  }
  function onArtifact(id: string) {
    if (id === "proof" && ready) {
      rememberFocus()
      finalization.openProof()
      return
    }
    if (id === "history") return openHistory()
    if (id === "proof" && step >= 3) return demo.act(jumpTo(4))
    const chapter = chapters.find(
      (c) => c.id === (id === "evidence" ? "S4" : id === "plan" ? "S6" : id),
    )
    if (chapter) openChapter(chapter.path)
  }
  const summary: DemoTurn | undefined =
    step === 0
      ? undefined
      : {
          user: "",
          answer:
            approved && step === 4
              ? t(
                  "这份九章申请书已定稿。你可以从研究依据开始读，也可以直接查看两页 PDF 样稿。",
                  "The nine chapters are approved. Start with the evidence or go straight to the two-page PDF.",
                )
              : [
                  copy.objective,
                  step > 1 && copy.finding,
                  step >= 3 &&
                    t("九章正文已保存。", "All nine chapters are saved."),
                ]
                  .filter(Boolean)
                  .join(" "),
          artifact:
            step === 1
              ? "evidence"
              : step === 2
                ? "plan"
                : step === 4 && ready
                  ? "proof"
                  : "S7",
        }
  const highlights: DemoHighlight[] = []
  if (results && step >= 3) {
    for (const [id, label, title, detail] of [
      [
        "S4",
        "§ 4",
        t("依据从哪里来？", "Which sources support the study?"),
        t(
          "对照订单回放、基线算法和车辆调度规则。",
          "Trace the replay log, the baseline algorithm and the dispatch rules.",
        ),
      ],
      [
        "S6",
        "§ 6",
        t("怎样判断方案有效？", "What counts as success?"),
        copy.objective,
      ],
      [
        "S7",
        "§ 7",
        t("怎样公平比较两种方案？", "How are the two methods compared?"),
        t(
          "在同一批模拟订单上进行逐晚配对回放。",
          "Replay the same simulated orders for both policies each evening.",
        ),
      ],
    ]) {
      highlights.push({
        id,
        label,
        title,
        detail,
        active: reader?.id === id,
        dialog: true,
      })
    }
    if (state.applied.length)
      highlights.push({
        id: "history",
        label: `V${revision}`,
        title: t("研究方法改了什么？", "What changed in Methods?"),
        detail: t(
          "逐段对比作者采用的修改和原稿。",
          "Compare the accepted edits with the original passages.",
        ),
        dialog: true,
      })
    if (ready)
      highlights.push({
        id: "proof",
        label: "PDF",
        title: t("检查排版样稿", "Inspect the proof"),
        detail: `${copy.layout} · ${t("两页 A4，含表格、公式和参考资料", "Two A4 pages with a table, equation and references")}`,
        dialog: true,
      })
  }

  return (
    <PaperDataProvider
      key={workspaceId}
      snapshot={demoSnapshot(workspace, regions, {
        batches: annotations.batches,
      })}
      papers={papers}
      regions={annotations.regions}
      fetch={demoHistory(versions)}
    >
      <DemoWorkspace
        demo={demo}
        title={workspace.title}
        stages={stages}
        guide={
          !reader && !history && (step === 4 || finalization.dialogOpen)
            ? { step: 4, ...finalization.guide }
            : guide
        }
        onStage={(index) => demo.jump(jumpTo(index))}
        onArtifact={onArtifact}
        summary={summary}
        highlights={highlights}
        prompt={
          step === 0 && state.chosen
            ? {
                text: turns.direction.user,
                send: () => demo.act(jumpTo(1), turns.direction),
              }
            : undefined
        }
        intake={
          intake && (
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <ProposalStartExperience
                workspaceId={workspaceId}
                modelReady
                submitting={busy}
                materials={[]}
                sampleBriefs={copy.briefs}
                onConfigureModel={noop}
                onUploadDraft={noop}
                onUploadReferences={noop}
                onStart={({ brief }) =>
                  demo.act(
                    { started: true },
                    {
                      user: brief,
                      tools: [
                        t("提取配送约束", "Identify dispatch constraints"),
                      ],
                      answer: t(
                        "车辆必须完成正在行驶的路段，但可以调整后续站点。请在项目中选择优先减少超时，还是缩短里程。",
                        "Vehicles must finish their current leg, but the remaining stops can be reordered. In the project, choose whether to reduce late deliveries or shorten routes.",
                      ),
                    },
                  )
                }
              />
            </div>
          )
        }
      >
        {(dismiss) => (
          <ProposalFilesWorkspace
            project={workspace}
            activeSource={activeSource}
            onOpenHistory={openHistory}
            onOpenFile={openChapter}
            onUploadSource={noop}
            onCreateFile={unavailable}
            onCreateFolder={unavailable}
            onDelete={noop}
            canDelete={() => false}
            nextAction={
              step === 4 ? (
                <div className="proposal-action-panel">
                  <ProposalRoadmap guidance={guidance} />
                  <div className="flex min-w-0 flex-col gap-2 px-3 pb-3">
                    {finalization.panel(dismiss)}
                  </div>
                </div>
              ) : (
                <ProposalGuidancePanel
                  guidance={guidance}
                  modelReady
                  busy={busy}
                  hasDraft={step >= 3}
                  onConfigure={noop}
                  onStart={() =>
                    dismiss(() =>
                      document
                        .querySelector<HTMLTextAreaElement>(
                          '[data-testid="proposal-start-experience"] textarea',
                        )
                        ?.focus(),
                    )
                  }
                  onAsk={(prompt) => {
                    dismiss()
                    ask(prompt)
                  }}
                  onReview={() => demo.act(jumpTo(4))}
                  onOpenChapter={openChapter}
                />
              )
            }
          />
        )}
      </DemoWorkspace>
      {reader && (
        <ProposalFileDialog
          key={reader.path}
          target={{
            workspaceId,
            path: reader.path,
            versionId: activeSource.id,
            hash: activeSource.content_hash,
          }}
          activeSource={activeSource}
          chapterReview={step >= 3 ? chapterReview : undefined}
          samplePassages={
            reader.id === "S7"
              ? edits.map(({ quote, note }) => ({ quote, instruction: note }))
              : undefined
          }
          onClose={() => setFile(undefined)}
          onOpenFile={openChapter}
          onRestoreFocus={restoreFocus}
          onRequestAgent={noop}
        />
      )}
      <PaperVersionHistory
        open={history}
        onOpenChange={(open) => {
          setHistory(open)
          if (!open && step >= 3 && state.applied.length)
            demo.change({ compared: true })
        }}
        hideTrigger
        workspaceId={workspaceId}
        activeSource={activeSource}
        sourceVersions={workspace.source_versions ?? []}
        candidates={[]}
        onChanged={noop}
        onCloseAutoFocus={restoreFocus}
      />
      {finalization.dialogs}
    </PaperDataProvider>
  )
}
