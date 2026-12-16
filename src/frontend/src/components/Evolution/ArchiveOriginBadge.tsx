import { ArchiveRestore, ChevronDown, Info } from "lucide-react"
import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import type { ArchiveOrigin, TaskStatus } from "@/client"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useEvolution } from "@/hooks/useEvolution"
import { formatDateTime } from "@/lib/utils"

export default function ArchiveOriginBadge({
  origin,
  status,
  taskId,
}: {
  origin: ArchiveOrigin
  status: TaskStatus
  taskId: string
}) {
  const { t } = useTranslation()
  const { effectiveTaskId, evolutionData } = useEvolution()
  const graph = useMemo(() => {
    if (!origin.has_evidence || taskId !== effectiveTaskId) return null
    const { nodes, unscoredNodes } = evolutionData
    const total = nodes.length + unscoredNodes.length
    if (!total) return null
    let recovered = 0
    for (const group of [nodes, unscoredNodes]) {
      for (const node of group) {
        if (node.fileName?.endsWith(".md")) recovered++
      }
    }
    return { total, recovered, scored: nodes.length }
  }, [effectiveTaskId, evolutionData, origin.has_evidence, taskId])
  const recovery = graph?.recovered
    ? t("evolution.archiveOrigin.recovered", { count: graph.recovered })
    : null
  const title = t(
    origin.has_evidence
      ? "evolution.archiveOrigin.evidence"
      : "evolution.archiveOrigin.inputs",
  )
  const legacy = origin.platform_version === "legacy"
  const details = [
    ...(legacy
      ? []
      : [
          [
            t("evolution.archiveOrigin.version"),
            `v${origin.number} · ${t(`evolution.taskStatus.${origin.status}`)}`,
          ],
          [
            t("evolution.archiveOrigin.created"),
            formatDateTime(origin.created_time),
          ],
        ]),
    [
      t("evolution.archiveOrigin.platform"),
      legacy
        ? t("evolution.archiveOrigin.legacy")
        : `LLM4AD ${origin.platform_version}`,
    ],
    [t("evolution.archiveOrigin.received"), formatDateTime(origin.imported_at)],
  ]
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="archive-origin"
          className="inline-flex shrink-0 items-center gap-1 rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {recovery ? (
            <Info
              className="size-3 text-amber-600 dark:text-amber-300"
              aria-label={recovery}
            />
          ) : (
            <ArchiveRestore className="size-3" />
          )}
          {title}
          <ChevronDown className="size-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-72 max-w-[calc(100vw-1.5rem)] space-y-3 p-3 text-xs"
        aria-label={title}
      >
        {graph && (
          <div className="space-y-1.5 leading-relaxed">
            <p data-testid="archive-node-count" className="font-medium">
              {t("evolution.archiveOrigin.graph", graph)}
            </p>
            {recovery && (
              <p
                data-testid="archive-node-recovery"
                className="text-amber-700 dark:text-amber-300"
              >
                {recovery}
              </p>
            )}
          </div>
        )}
        <p className="leading-relaxed">
          {t(
            origin.has_evidence
              ? "evolution.archiveOrigin.historyHint"
              : status === "uninitialized"
                ? "evolution.archiveOrigin.draftHint"
                : "evolution.archiveOrigin.runHint",
          )}
        </p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5 border-t pt-2">
          {details.map(([name, value]) => (
            <div className="contents" key={name}>
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="min-w-0 break-words text-right tabular-nums">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  )
}
