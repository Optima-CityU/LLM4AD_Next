import { FastForward } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { PaperRegion } from "@/client"
import { PaperRegionProvider } from "@/components/Paper/PaperRegionWorkbench"
import RebuttalAnnotations from "@/components/Paper/RebuttalAnnotations"
import { CitationProvider } from "@/components/Paper/RebuttalCitationContext"
import RebuttalSourceDialog from "@/components/Paper/RebuttalSourceDialog"
import { ReplyCheck } from "@/components/Paper/RebuttalStudio"
import RebuttalWorkbench, {
  type RebuttalWorkbenchProps,
} from "@/components/Paper/RebuttalWorkbench"
import { Button } from "@/components/ui/button"
import { PaperDataProvider } from "@/hooks/paperServices"
import { buildCitationIndex } from "@/lib/rebuttalCitations"
import DemoWorkspace, { type DemoHighlight } from "./DemoWorkspace"
import { useExerciseSources } from "./RebuttalDemoSources"
import { rebuttalData, reviewers } from "./rebuttalData"
import {
  allCurrent,
  checkpoint,
  completed,
  confirmed,
  type Exercise,
  initial,
  revise,
  schema,
  selections,
} from "./rebuttalExercise"
import { useRebuttalGuide } from "./rebuttalExerciseGuide"
import { directions } from "./rebuttalExerciseText"
import {
  draftReplies,
  graphNode,
  manuscriptPath,
  pointForRegion,
  requestNode,
  selectedNode,
} from "./rebuttalExerciseWorkspace"
import {
  type DemoPageProps,
  type DemoSession,
  type DemoTurn,
  useDemoSession,
} from "./useDemoSession"
import "./RebuttalDemo.css"

export default function RebuttalDemo({ results, userKey }: DemoPageProps) {
  const demo = useDemoSession({
    kind: "rebuttal",
    results,
    userKey,
    initial,
    completed,
    schema,
  })
  return <ExerciseSession key={demo.workspaceId} demo={demo} />
}

function ExerciseSession({ demo }: { demo: DemoSession<Exercise> }) {
  const { state, zh, busy, results, workspaceId, paused } = demo
  const data = useMemo(() => rebuttalData(zh), [zh])
  const [target, setTarget] = useState<{
    region: PaperRegion
    key: number
  } | null>(null)
  const {
    workspace,
    source,
    template,
    papers,
    regions,
    fetch,
    snapshot,
    proposed,
    tree,
    model,
    pointLabel,
  } = useExerciseSources(demo, data, () => setTarget(null))
  const { analyze, assemble, remaining, chair, t } = directions(zh)
  const { phase, selected, assembled } = state
  const [path, setPath] = useState<string>()
  const [visit, setVisit] = useState(0)
  const wasPaused = useRef(paused)
  useEffect(() => {
    // The inspector can be collapsed or showing the compiled text without changing the selected node.
    if (
      wasPaused.current &&
      !paused &&
      selected === "B.2" &&
      !state.checked.includes("B.2")
    )
      setVisit((value) => value + 1)
    wasPaused.current = paused
  }, [paused, selected, state.checked])
  const point = data.points.find(
    (p) => p.id === pointForRegion(target?.region.id ?? ""),
  )
  const current = allCurrent(state)
  const hasShortcut = state.checked.includes("B.2") && !current
  const navigate = (node: string) => {
    const next = selectedNode(node)
    if (
      !next ||
      busy ||
      (next === "ac" && !state.chair) ||
      (next === "B" && phase === "intake") ||
      (next.includes(".") && phase !== "draft") ||
      (next.startsWith("summary:") &&
        !reviewers.some(
          (id) => next === `summary:${id}` && confirmed(state, id),
        ))
    )
      return
    if (next !== selected) demo.change({ selected: next })
  }
  const select = (id: string) => {
    if (busy) return
    const selection = selections.find((node) => node === id)
    if (!selection) return
    navigate(graphNode(selection))
    setVisit((value) => value + 1)
  }
  const guide = useRebuttalGuide(demo, proposed, () => select("B.2"))
  const write: NonNullable<RebuttalWorkbenchProps["onWrite"]> = (
    kind,
    _prompt,
    reviewId,
  ) => {
    if (busy) return false
    if (kind === "analyze" && phase === "ready") {
      demo.act(draftReplies(state), analyze)
      return true
    }
    if (kind === "assemble") {
      const id = reviewers.find((id) => id === reviewId)
      if (!id) return false
      const next = revise(state, { kind: "assemble", id })
      if (next === state) return false
      demo.act(next, assemble(id))
      return true
    }
    if (kind === "chair" && current && !state.chair) {
      demo.act(revise(state, { kind: "chair" }), chair)
      return true
    }
    return false
  }
  function advise(region: PaperRegion) {
    const item = data.points.find((p) => p.id === pointForRegion(region.id))
    if (!item || busy) return false
    const label = pointLabel(item.id)
    demo.act(item.id === "B.2" ? { advised: true } : {}, {
      user: t(
        `请帮我核对 ${label} 的措辞，先给建议。`,
        `Review the wording in ${label} and give advice first.`,
      ),
      tools: [
        t("对照评审原文", "Read the original concern"),
        t("核对论文证据", "Check manuscript evidence"),
      ],
      answer: [
        item.evidence,
        ...item.edits.map((edit) => edit.note),
        t(
          "回复未修改。若要查看候选改动，请重新打开讨论，单独请求修改。",
          "The reply is unchanged. Reopen the discussion and request edits separately to compare suggestions.",
        ),
      ].join("\n\n"),
      artifact: item.id,
    })
    return true
  }
  const summary: DemoTurn = {
    user: "",
    answer: state.chair
      ? t(
          "七条回复、三份汇总和独立的领域主席信均已完成。选择任一节点查看证据。",
          "Seven replies, three reviewer responses and the chair letter are ready. Choose a node to inspect its evidence.",
        )
      : current
        ? remaining.answer
        : phase === "draft"
          ? analyze.answer
          : phase === "ready"
            ? t(
                "三份审稿意见已齐。选择回复立场，再开始分析。",
                "All three reviews are ready. Choose a stance before you analyze them.",
              )
            : t(
                "模拟稿件与 A、C 两份评审已就绪。在工作区添加审稿人 B 的意见。",
                "The sample manuscript and reports A and C are ready. Add reviewer B’s report in the workspace.",
              ),
    artifact: state.chair
      ? "ac"
      : current
        ? "summary:B"
        : phase === "draft"
          ? "B.2"
          : phase === "ready"
            ? "B"
            : undefined,
  }
  const highlights: DemoHighlight[] = data.points
    .filter((p) => ["A.1", "B.2", "C.2"].includes(p.id))
    .map((p) => ({
      id: p.id,
      label: pointLabel(p.id),
      title: p.title,
      detail: p.question,
      active: p.id === selected,
    }))
  if (assembled.includes("B"))
    highlights.push({
      id: "summary:B",
      label: "B",
      title: t("给审稿人 B 的回复", "Response to reviewer B"),
      detail: t(
        "逐条核对降幅与里程代价。",
        "Compare the rate change and distance cost.",
      ),
      active: selected === "summary:B",
    })
  if (state.chair)
    highlights.push({
      id: "ac",
      label: "AC",
      title: data.stages[4],
      detail: t(
        "查看三份回复的核心澄清与证据边界。",
        "Read the main clarifications and limits of the evidence.",
      ),
      active: selected === "ac",
    })
  const onOpenSource = (file?: string) => setPath(file ?? manuscriptPath)
  const onAnnotate = (region: PaperRegion) =>
    setTarget((prev) => ({ region, key: (prev?.key ?? 0) + 1 }))
  const citations = useMemo(() => {
    if (!target) return
    return buildCitationIndex(tree, model, snapshot, data.stages[4])
  }, [target, tree, model, snapshot, data])
  return (
    <PaperDataProvider
      snapshot={snapshot}
      papers={papers}
      regions={regions}
      fetch={fetch}
    >
      <PaperRegionProvider workspaceId={workspaceId} onOpenFile={onOpenSource}>
        <DemoWorkspace
          demo={demo}
          title={data.title}
          stages={data.stages}
          guide={guide}
          onStage={(index) => {
            setTarget(null)
            setPath(undefined)
            demo.jump({
              ...checkpoint(index),
              review: undefined,
              manual: undefined,
              advised: undefined,
              stance: undefined,
              letterStance: undefined,
            })
            setVisit((n) => n + 1)
          }}
          summary={summary}
          highlights={results && phase === "draft" ? highlights : undefined}
          onArtifact={select}
        >
          <RebuttalWorkbench
            workspace={workspace}
            onOpenSource={onOpenSource}
            requestedNode={requestNode(selected, visit)}
            onNodeChange={navigate}
            onAsk={() => false}
            onWrite={write}
            onDiscuss={onAnnotate}
            onAnnotate={onAnnotate}
            onRequestAgent={() => {}}
            annotationDock={null}
            history={null}
            progress={null}
            assistantBusy={busy}
            readOnlyHint={t(
              "示例仅支持添加 B 的评审并编辑逐点回复。",
              "The example supports adding review B and editing individual replies.",
            )}
            reviewTemplate={phase === "intake" ? template : undefined}
            stance={{
              value: state.stance ?? "balanced",
              onChange: (stance) => demo.change({ stance }),
            }}
          />
          {hasShortcut && (
            <div className="demo-rebuttal-shortcut">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                data-demo-target="remaining"
                onClick={() =>
                  demo.act(revise(state, { kind: "remaining" }), remaining)
                }
              >
                <FastForward aria-hidden />
                {t(
                  "演示其余核对并汇总三份回复",
                  "Simulate remaining checks and assemble all three responses",
                )}
              </Button>
            </div>
          )}
        </DemoWorkspace>
        {path && (
          <RebuttalSourceDialog
            source={source}
            mainPath={manuscriptPath}
            initialPath={path}
            onClose={() => setPath(undefined)}
          />
        )}
        {target && citations && (
          <CitationProvider
            source={source}
            index={citations}
            mainPath={manuscriptPath}
            navigate={navigate}
          >
            <RebuttalAnnotations
              workspaceId={workspaceId}
              workspace={workspace}
              target={target}
              onAsk={() => advise(target.region)}
              onRequestAgent={() => {}}
              samplePassages={point?.edits.map((item, index) => ({
                ...item,
                label: t(`示例句 ${index + 1}`, `Passage ${index + 1}`),
              }))}
              renderReplyActions={(region) => (
                <ReplyCheck region={region} workspaceId={workspaceId} dialog />
              )}
            />
          </CitationProvider>
        )}
      </PaperRegionProvider>
    </PaperDataProvider>
  )
}
