import { AlertCircle, CheckCircle2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { PaperRegion } from "@/client"
import {
  type needsRebuttalCheck,
  RebuttalProse,
  type RebuttalReading,
} from "@/components/Paper/RebuttalBranches"
import {
  RebuttalCopy,
  RebuttalManualField,
  useRebuttalEditor,
} from "@/components/Paper/RebuttalEditing"
import type { RebuttalWorkbenchProps } from "@/components/Paper/RebuttalWorkbench"
import type { RebuttalTree } from "@/lib/rebuttalTree"
import { usePaperRegionWorkbench } from "./PaperRegionWorkbench"
import { CitationCards, CitedReply } from "./RebuttalCitationCards"
import { useRebuttalCitations } from "./RebuttalCitationContext"
import { RebuttalReader } from "./RebuttalMarkdown"

const key = "paper.rebuttalTree"

type SectionProps = {
  tree: RebuttalTree
  actions: RebuttalWorkbenchProps
  regions: PaperRegion[]
}

export function RebuttalPaper({ tree, regions, actions }: SectionProps) {
  const { t } = useTranslation()
  const summaries = regions.filter(
    (region) => region.kind === "baseline_summary" && region.content,
  )
  return (
    <section className="rb-inset">
      <p>{t(`${key}.readOnly`)}</p>
      {tree.constraints.length > 0 && (
        <p className="rb-meta">{tree.constraints.join(" · ")}</p>
      )}
      {summaries.length > 0 ? (
        summaries.map((region) => (
          <RebuttalManualField
            key={region.id}
            workspace={actions.workspace}
            region={region}
          />
        ))
      ) : (
        <>
          {tree.paperSummary && <RebuttalProse content={tree.paperSummary} />}
          {tree.summary && <RebuttalProse content={tree.summary} />}
        </>
      )}
    </section>
  )
}

export function DocumentText({
  actions,
  id,
  region,
  content,
  plain,
}: {
  actions: RebuttalWorkbenchProps
  id: "chair" | "submission"
  region?: PaperRegion
  content: string
  plain?: boolean
}) {
  const { t } = useTranslation()
  const sources = useRebuttalCitations()
  const citations = sources
    ? id === "chair"
      ? sources.index.chairSources
      : sources.index.submission
    : []
  const label = t(`${key}.${id === "chair" ? "chair" : "full"}`)
  const edit = useRebuttalEditor({
    workspace: actions.workspace,
    id,
    region,
    current: content,
    plain,
  })
  return (
    <section className="rb-document" data-testid={`rebuttal-${id}`}>
      <div className="rb-actions">
        <h3 className="rb-push">{label}</h3>
        {content && <RebuttalCopy content={content} />}
        {edit.trigger}
      </div>
      {edit.panel ??
        (content ? (
          sources && citations.length ? (
            <>
              <CitedReply
                content={content}
                plain={plain}
                citations={citations}
                onOpen={sources.open}
              />
              <CitationCards citations={citations} onOpen={sources.open} />
            </>
          ) : (
            <RebuttalReader content={content} plain={plain} />
          )
        ) : (
          <p className="rb-meta">
            {t(
              id === "chair"
                ? "paper.rebuttal.chair.emptyTitle"
                : `${key}.emptyFull`,
            )}
          </p>
        ))}
    </section>
  )
}

function Guidance({
  actions,
  label,
  regions,
  items,
}: {
  actions: RebuttalWorkbenchProps
  label: string
  regions: PaperRegion[]
  items: string[]
}) {
  const remaining = [...items]
  for (const region of regions) {
    const position = remaining.indexOf(region.content)
    if (position !== -1) remaining.splice(position, 1)
  }
  if (!regions.length && !remaining.length) return null
  return (
    <section className="rb-guidance">
      <h3>
        {label} · {regions.length + remaining.length}
      </h3>
      {regions.map((region) => (
        <RebuttalManualField
          key={region.id}
          workspace={actions.workspace}
          region={region}
        />
      ))}
      {remaining.map((item, index) => (
        <RebuttalProse key={index} content={item} />
      ))}
    </section>
  )
}

export function RebuttalSummary({
  tree,
  actions,
  regions,
  reading,
}: SectionProps & { reading: RebuttalReading }) {
  const { t } = useTranslation()
  const { workspace } = actions
  const confirmed = new Set(
    usePaperRegionWorkbench()?.query.data?.checked_region_ids ?? [],
  )
  const needsCheck = (reply: Parameters<typeof needsRebuttalCheck>[0]) =>
    !reply.region || !confirmed.has(reply.region.id)
  const check = tree.reports.flatMap((report) =>
    report.replies.filter(needsCheck),
  )
  if (tree.shared && needsCheck(tree.shared)) check.push(tree.shared)
  const pending = tree.total - tree.covered
  return (
    <section className="rb-inset rb-summary" data-testid="rebuttal-summary">
      <h3>{t(`${key}.checklist`, { pending, check: check.length })}</h3>
      {tree.ready && !check.length && !pending && (
        <p className="rb-ready">
          <CheckCircle2 aria-hidden="true" />
          {t(`${key}.ready`)}
        </p>
      )}
      {tree.reports.map((report) => {
        const points = report.replies.filter(needsCheck)
        if (!points.length && !report.pending.length) return null
        return (
          <div key={report.id} className="rb-checks">
            <strong>{report.label}</strong>
            {report.pending.map((question) => (
              <button
                type="button"
                className="rb-action"
                key={question.id}
                onClick={() =>
                  reading.jump(`question:${question.id}`, report.id)
                }
              >
                {t(`${key}.pending`)} · {question.text}
              </button>
            ))}
            {points.map((reply) => (
              <button
                type="button"
                className="rb-action"
                key={reply.key}
                onClick={() => reading.jump(reply.key, report.id)}
              >
                {t(`${key}.check`)} · {reply.title}
              </button>
            ))}
          </div>
        )
      })}
      {tree.shared && (
        <button
          type="button"
          className="rb-action rb-outline"
          onClick={() => reading.jump("shared")}
        >
          {t(`${key}.seeShared`)} · {tree.shared.title}
        </button>
      )}
      {tree.legacy && (
        <div className="rb-notice">
          <p>{t(`${key}.legacy`)}</p>
        </div>
      )}
      {tree.needsAssembly && (
        <div className="rb-notice" data-testid="rebuttal-assembly-warning">
          <strong>
            <AlertCircle aria-hidden="true" />
            {t(`${key}.assembly`)}
          </strong>
          <p>{t(`${key}.assemblyHint`)}</p>
        </div>
      )}
      <DocumentText
        id="submission"
        actions={actions}
        region={tree.full}
        content={tree.submission}
        plain={tree.plain}
      />
      <Guidance
        actions={actions}
        label={t(`${key}.author`)}
        regions={regions.filter((r) => r.kind === "author_needed_issue")}
        items={tree.authorIssues}
      />
      <Guidance
        actions={actions}
        label={t(`${key}.findings`)}
        regions={regions.filter(
          (r) => r.kind === "baseline_finding" || r.kind === "rebuttal_finding",
        )}
        items={tree.findings}
      />
      {workspace.proposal_stage_states?.ac_summary?.status === "stale" &&
        tree.chairText && (
          <p className="rb-caution">{t(`${key}.staleChair`)}</p>
        )}
      <DocumentText
        id="chair"
        actions={actions}
        region={tree.chair}
        content={tree.chairText}
      />
    </section>
  )
}
