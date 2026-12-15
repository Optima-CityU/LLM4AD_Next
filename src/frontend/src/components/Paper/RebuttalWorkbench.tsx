import { type ReactNode, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { PaperRegion, PaperWorkspaceDetail } from "@/client"
import type { PaperRegionAgentRequest } from "@/lib/paperRegions"
import { buildRebuttalTree, type RebuttalStep } from "@/lib/rebuttalTree"
import { usePaperRegionWorkbench } from "./PaperRegionWorkbench"
import { RebuttalPoint, type RebuttalReading } from "./RebuttalBranches"
import "./RebuttalWorkbench.css"
import type { ReviewTemplate } from "./RebuttalEditing"
import type { Stance } from "./RebuttalStance"
import { RebuttalStudio } from "./RebuttalStudio"

export type { RebuttalStep } from "@/lib/rebuttalTree"

export type RebuttalWorkbenchProps = {
  workspace: PaperWorkspaceDetail
  onOpenSource: (path?: string) => void
  onHistory?: () => void
  onVisited?: () => void
  requestedNode?: { id: string; key: number }
  onAsk: (prompt: string) => boolean
  onWrite?: (
    kind: "analyze" | "assemble" | "chair",
    prompt: string,
    reviewId?: string,
  ) => boolean
  onNodeChange?: (id: string) => void
  stance?: { value: Stance; onChange: (level: Stance) => void }
  reviewTemplate?: ReviewTemplate
  readOnlyHint?: string
  onDiscuss: (region: PaperRegion) => void
  onAnnotate: (region: PaperRegion) => void
  annotationDock: ReactNode
  history: ReactNode
  activityTitle?: string
  assistantBusy?: boolean
  canRegenerate?: () => boolean
  progress: ReactNode | ((visit: (step: RebuttalStep) => void) => ReactNode)
  onRequestAgent: (request: PaperRegionAgentRequest) => void
}

const key = "paper.rebuttalTree"
const noRegions: PaperRegion[] = []

function Workbench(actions: RebuttalWorkbenchProps) {
  const { t } = useTranslation()
  const { workspace } = actions
  const context = usePaperRegionWorkbench()
  const regions = context?.query.data?.regions ?? noRegions
  const tree = useMemo(
    () => buildRebuttalTree(workspace, regions),
    [workspace, regions],
  )
  const storage = `rebuttal-reading:${workspace.id}:${workspace.active_source_version_id}`
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const reading: RebuttalReading = {
    step: "replies",
    unseen: new Set(),
    expanded: (id, initial = false) => expanded[id] ?? initial,
    toggle: (id, open) => setExpanded((old) => ({ ...old, [id]: open })),
    jump: (id) => setExpanded((old) => ({ ...old, [id]: true })),
  }
  return (
    <RebuttalStudio
      actions={actions}
      tree={tree}
      regions={regions}
      reading={reading}
      storage={storage}
    >
      <section className="rb-inset rb-unlinked" data-testid="rebuttal-unlinked">
        <h3>{t(`${key}.unlinked`)}</h3>
        <p>{t(`${key}.unlinkedHint`)}</p>
        {tree.unlinkedReports.map((text, index) => (
          <pre className="rb-prose" key={index}>
            {text}
          </pre>
        ))}
        {tree.unlinkedQuestions.map((question, index) => (
          <p key={index}>{question.text}</p>
        ))}
        {tree.unlinked.map((reply) => (
          <RebuttalPoint
            key={reply.key}
            actions={actions}
            reading={reading}
            reply={reply}
          />
        ))}
      </section>
    </RebuttalStudio>
  )
}
/** This pane owns reading state only. Navigation never changes the assistant's stage. */
export default function RebuttalWorkbench(props: RebuttalWorkbenchProps) {
  return (
    <Workbench
      key={`${props.workspace.id}:${props.workspace.active_source_version_id}`}
      {...props}
    />
  )
}
