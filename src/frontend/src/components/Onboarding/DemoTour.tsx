import { useNavigate } from "@tanstack/react-router"
import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { DemoPhase } from "@/hooks/useDemoMode"
import { setDemoPhase, useDemoState } from "@/hooks/useDemoMode"
import { useEvolution } from "@/hooks/useEvolution"

import { DemoTourOverlay } from "./DemoTourOverlay"

/** Algorithm phases and navigation stay independent of the spotlight renderer. */
interface Step {
  selector: string
  phase: DemoPhase
  titleKey: string
  contentKey: string
  titleFallback: string
  contentFallback: string
  placement?: "top" | "bottom" | "left" | "right"
  manualNext?: boolean
  manualNextPhase?: DemoPhase
  /** Inner pulse ring on the actionable button inside a wide spotlight. */
  pulseSelector?: string
  /** If true, advance to this step the moment its anchor mounts. */
  autoAdvanceOnAnchor?: boolean
  /** Hide the Back button on this step (e.g. a sub-step that mustn't be undone). */
  hideBack?: boolean
}

const PHASE_ORDER: DemoPhase[] = [
  "uninitialized",
  "configuring",
  "building",
  "running",
  "completed",
]

const STEPS: Step[] = [
  {
    phase: "uninitialized",
    selector: '[data-tour="new-task-btn"]',
    titleKey: "demoTour.create.title",
    contentKey: "demoTour.create.content",
    titleFallback: "Step 1 · Create a task",
    contentFallback: 'Click "New task" to follow the full guided experience.',
    placement: "right",
  },
  {
    phase: "uninitialized",
    selector: '[data-tour="create-task-dialog"]',
    titleKey: "demoTour.createSubmit.title",
    contentKey: "demoTour.createSubmit.content",
    titleFallback: "Step 1b · Pick a build mode",
    contentFallback:
      'AI Build is selected, name pre-filled — click "Create" to continue.',
    placement: "right",
    autoAdvanceOnAnchor: true,
    pulseSelector: '[data-tour="create-task-submit"]',
    // Going back to step 1 would have to close the dialog the user just
    // opened — not worth supporting.
    hideBack: true,
  },
  {
    phase: "configuring",
    selector: '[data-tour="demo-task-row"]',
    titleKey: "demoTour.taskRow.title",
    contentKey: "demoTour.taskRow.content",
    titleFallback: "Step 2 · Your task appears in the sidebar",
    contentFallback:
      "The task you just created shows up in the left task list. In real projects you'll see every task here — click any row to switch between them.",
    placement: "right",
    manualNext: true,
  },
  {
    phase: "configuring",
    selector: '[data-tour="ai-chat-panel"]',
    titleKey: "demoTour.send.title",
    contentKey: "demoTour.send.content",
    titleFallback: "Step 3 · Chat with the AI",
    contentFallback:
      'Click "Send" to step through the conversation. The AI gathers your requirements then asks whether to start building.',
    placement: "left",
    pulseSelector: '[data-tour="ai-send"]',
  },
  {
    phase: "building",
    selector: '[data-tour="ai-preview-body"]',
    titleKey: "demoTour.building.title",
    contentKey: "demoTour.building.content",
    titleFallback: "Step 4 · Wait while the build runs",
    contentFallback:
      "The progress bar fills as the agent moves through Gathering → Build → Review. Generated files appear below.",
    placement: "right",
    manualNext: true,
  },
  {
    phase: "building",
    selector: '[data-tour="ai-run"]',
    titleKey: "demoTour.run.title",
    contentKey: "demoTour.run.content",
    titleFallback: "Step 5 · Submit and start the auto-design loop",
    contentFallback:
      'Click "Submit & Run" to kick off evolution — candidates appear generation by generation.',
    placement: "right",
  },
  {
    phase: "running",
    selector: '[data-tour="result-canvas"]',
    titleKey: "demoTour.canvas.title",
    contentKey: "demoTour.canvas.content",
    titleFallback: "Step 6 · Watch the design process unfold",
    contentFallback:
      "Inspect the evolution graph — every node is one algorithm the system designed. Logs stream in alongside.",
    placement: "right",
    manualNext: true,
    manualNextPhase: "completed",
  },
  {
    phase: "completed",
    selector: '[data-tour="demo-best-summary"]',
    titleKey: "demoTour.ide.title",
    contentKey: "demoTour.ide.content",
    titleFallback: "Step 7 · Read the final algorithm",
    contentFallback:
      "Click the IDE tab to read the algorithm LLM4AD_Next evolved.",
    placement: "bottom",
  },
  {
    phase: "completed",
    selector: '[data-tour="demo-ide-code"]',
    titleKey: "demoTour.ideCode.title",
    contentKey: "demoTour.ideCode.content",
    titleFallback: "Step 8 · Skim the generated code",
    contentFallback:
      "This is the algorithm — greedy nearest-neighbor with 2-opt refinement. Skim through it, then click Got it to wrap up.",
    placement: "left",
    manualNext: true,
  },
  {
    phase: "completed",
    // Final step — no anchor, tooltip lands centered. The exit affordance
    // lives in the tooltip itself per leadership #9.
    selector: "",
    titleKey: "demoTour.exit.title",
    contentKey: "demoTour.exit.content",
    titleFallback: "You're ready",
    contentFallback:
      "Head back to the project list, configure an LLM provider, and create your first real project.",
    placement: "bottom",
    manualNext: true,
  },
]

export default function DemoTour() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const demoState = useDemoState()
  const { activeTab } = useEvolution()
  const [subStepIdx, setSubStepIdx] = useState(0)

  // Start each phase at its first step.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-fire on phase change
  useEffect(() => {
    setSubStepIdx(0)
  }, [demoState.phase])

  // IDE tab listener: completed-phase step 7 advances to step 8 the moment
  // the user actually opens the IDE tab. Tracks previous activeTab so
  // hitting Back to step 7 doesn't immediately bounce forward again.
  const prevTabRef = useRef<string | null>(null)
  useEffect(() => {
    const prev = prevTabRef.current
    prevTabRef.current = activeTab
    if (demoState.phase !== "completed") return
    if (subStepIdx !== 0) return
    if (prev !== "ide" && activeTab === "ide") {
      setSubStepIdx(1)
    }
  }, [demoState.phase, subStepIdx, activeTab])

  const currentStep = useMemo(() => {
    const matching = STEPS.filter((s) => s.phase === demoState.phase)
    const idx = Math.min(subStepIdx, matching.length - 1)
    return matching[idx] ?? null
  }, [demoState.phase, subStepIdx])

  // Auto-advance to the next sub-step when its anchor appears in the DOM.
  useEffect(() => {
    const matching = STEPS.filter((s) => s.phase === demoState.phase)
    const next = matching[subStepIdx + 1]
    if (!next?.autoAdvanceOnAnchor) return
    let cancelled = false
    const tick = () => {
      if (cancelled) return
      const el = document.querySelector(next.selector) as HTMLElement | null
      if (el) {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          setSubStepIdx((i) => i + 1)
          return
        }
      }
      window.setTimeout(tick, 200)
    }
    const id = window.setTimeout(tick, 200)
    return () => {
      cancelled = true
      window.clearTimeout(id)
    }
  }, [demoState.phase, subStepIdx])

  if (!currentStep) return null

  const phaseIdx = PHASE_ORDER.indexOf(demoState.phase)
  const matching = STEPS.filter((s) => s.phase === demoState.phase)
  const isLastStepInPhase = subStepIdx >= matching.length - 1
  // Total step number for the "{n} / {total}" badge — count steps across
  // all phases so the user sees overall progress, not per-phase.
  const totalSteps = STEPS.length
  const stepNumber = STEPS.indexOf(currentStep) + 1
  const isFinalStep = stepNumber === totalSteps

  const canGoBack = !currentStep.hideBack && (subStepIdx > 0 || phaseIdx > 0)

  const handleAdvance = () => {
    if (isLastStepInPhase) {
      if (currentStep.manualNextPhase) {
        setDemoPhase(currentStep.manualNextPhase)
        return
      }
      // Final step — exit on the manualNext button.
      if (isFinalStep) {
        navigate({ to: "/projects" })
        return
      }
    }
    setSubStepIdx((i) => i + 1)
  }

  const handleBack = () => {
    if (subStepIdx > 0) {
      setSubStepIdx((i) => i - 1)
      return
    }
    if (phaseIdx <= 0) return
    const prevPhase = PHASE_ORDER[phaseIdx - 1]
    const prevSteps = STEPS.filter((s) => s.phase === prevPhase)
    // Find the last "user-facing" step in the previous phase. autoAdvance
    // steps (e.g. step 1b which only mounts when its anchor dialog appears)
    // would immediately advance again or sit on a missing anchor — skip them.
    let targetIdx = prevSteps.length - 1
    while (targetIdx > 0 && prevSteps[targetIdx]?.autoAdvanceOnAnchor) {
      targetIdx -= 1
    }
    setDemoPhase(prevPhase)
    const finalIdx = targetIdx
    window.setTimeout(() => setSubStepIdx(finalIdx), 0)
  }

  const handleExit = () => {
    navigate({ to: "/projects" })
  }

  return (
    <DemoTourOverlay
      selector={currentStep.selector}
      pulseSelector={currentStep.pulseSelector}
      placement={currentStep.placement}
      title={t(currentStep.titleKey, {
        defaultValue: currentStep.titleFallback,
      })}
      body={t(currentStep.contentKey, {
        defaultValue: currentStep.contentFallback,
      })}
      step={stepNumber}
      total={totalSteps}
    >
      <div>
        {canGoBack && (
          <button type="button" className="demo-tour-back" onClick={handleBack}>
            {t("demoTour.back", { defaultValue: "Back" })}
          </button>
        )}
      </div>
      <div>
        <button type="button" className="demo-tour-exit" onClick={handleExit}>
          {t("demoTour.exitDemo", { defaultValue: "Exit demo" })}
        </button>
        {currentStep.manualNext && (
          <button
            type="button"
            className="demo-tour-primary"
            onClick={handleAdvance}
          >
            {isFinalStep
              ? t("demoTour.finishExit", { defaultValue: "Exit demo" })
              : t("demoTour.gotIt", { defaultValue: "Got it" })}
          </button>
        )}
      </div>
    </DemoTourOverlay>
  )
}
