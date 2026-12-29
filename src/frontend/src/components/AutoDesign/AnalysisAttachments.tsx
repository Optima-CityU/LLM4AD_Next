import { useQuery } from "@tanstack/react-query"
import {
  Check,
  Code2,
  Copy,
  Download,
  MessageSquareText,
  RefreshCw,
} from "lucide-react"
import { useState } from "react"
import { useTranslation } from "react-i18next"

import {
  type AgentElementNode,
  analysisRunsForRow,
} from "@/components/AgentBridge/agentElementsModel"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import {
  type AnalysisRun,
  AnalysisUnavailable,
  analysisDetail,
  analysisKey,
  saveAnalysisFile,
} from "@/lib/autoDesignScripts"
import type { DesignStudioProps } from "@/lib/autoDesignStudio"
import { AnalysisFileCard } from "./AnalysisFileCard"

type Props = Pick<DesignStudioProps, "onDiscuss"> & {
  sessionId: string
  onRead?: () => void
}

const action =
  "inline-flex min-h-8 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 [&_svg]:size-3.5"

/** Use the persisted source for both downloads and copies, including cached runs. */
export function AnalysisScriptSource({
  id,
  script,
}: {
  id: string
  script: string
}) {
  const { t } = useTranslation()
  const [copied, copy] = useCopyToClipboard()
  const [failed, setFailed] = useState(false)
  const filename = `analysis-${id.slice(-8)}.py`
  return (
    <div className="mt-1 min-w-0 overflow-hidden rounded-md border bg-muted/30">
      <div className="flex flex-wrap items-center justify-end gap-x-1 border-b px-1">
        <span className="mr-auto px-1 font-mono text-xs text-muted-foreground">
          Python
        </span>
        <button
          type="button"
          className={action}
          onClick={async () => setFailed(!(await copy(script)))}
        >
          {copied === script ? <Check /> : <Copy />}
          {t(
            copied === script
              ? "autodesign.scripts.copied"
              : "autodesign.scripts.copy",
          )}
        </button>
        <button
          type="button"
          className={action}
          onClick={() =>
            saveAnalysisFile(
              new Blob([script], { type: "text/plain;charset=utf-8" }),
              filename,
            )
          }
        >
          <Download /> {t("autodesign.scripts.saveScript")}
        </button>
      </div>
      {failed && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {t("autodesign.scripts.copyFailed")}
        </p>
      )}
      <pre className="max-h-[36dvh] overflow-auto whitespace-pre p-3 text-xs leading-relaxed">
        <code>{script}</code>
      </pre>
    </div>
  )
}

export function ScriptLocation({ run }: { run: AnalysisRun }) {
  const { t } = useTranslation()
  if (run.script_save_failed)
    return (
      <p role="status" className="text-xs text-destructive">
        {t("autodesign.scripts.saveFailed")}
      </p>
    )
  if (!run.script_path) return null
  return (
    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {t("autodesign.scripts.saved")} <code dir="ltr">{run.script_path}</code>
    </p>
  )
}

function AnalysisAttachment({
  sessionId,
  run,
  onDiscuss,
  onRead,
}: Props & { run: AnalysisRun }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const scope = { sessionId, taskId: run.task_id }
  const query = useQuery({
    queryKey: [...analysisKey(scope), run.id],
    queryFn: ({ signal }) => analysisDetail(scope, run.id, signal),
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    gcTime: 0,
  })
  const label = run.label || t("autodesign.scripts.script")
  return (
    <section
      className="analysis-attachment mt-2 grid min-w-0 grid-cols-1 gap-1.5"
      data-testid="analysis-attachment"
      data-run-id={run.id}
      aria-label={label}
      onClickCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("button[aria-expanded]")
        )
          onRead?.()
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <strong title={label} className="truncate font-medium text-foreground">
          {label}
        </strong>
        {run.files.length > 0 && (
          <span>
            {t("autodesign.scripts.files", { count: run.files.length })}
          </span>
        )}
        {run.partial && (
          <span title={t("autodesign.scripts.partial")}>
            {t("autodesign.scripts.coverage")}
          </span>
        )}
      </div>
      <ScriptLocation run={run} />
      {run.files.map((file) => (
        <AnalysisFileCard
          inline
          key={file.name}
          scope={scope}
          id={run.id}
          file={file}
        />
      ))}
      <div className="flex flex-wrap items-center gap-x-1">
        <button
          className={action}
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Code2 />{" "}
          {t(open ? "autodesign.scripts.hide" : "autodesign.scripts.show")}
        </button>
        <button
          className={action}
          type="button"
          disabled={!onDiscuss || query.isError}
          onClick={() =>
            onDiscuss?.(
              t("autodesign.scripts.prompt", {
                task: scope.taskId,
                id: run.id,
              }),
              `${t("autodesign.scripts.reuse")} · ${label}`,
            )
          }
        >
          <MessageSquareText /> {t("autodesign.scripts.reuse")}
        </button>
      </div>
      {open &&
        (query.isError ? (
          <div role="alert" className="text-xs text-destructive">
            {t(
              query.error instanceof AnalysisUnavailable
                ? "autodesign.scripts.expired"
                : "autodesign.scripts.unavailable",
            )}
            <button
              type="button"
              className={action}
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw /> {t("autodesign.resultsStudio.retry")}
            </button>
          </div>
        ) : query.data ? (
          <AnalysisScriptSource id={run.id} script={query.data.script} />
        ) : (
          <p role="status" className="text-xs">
            {t("autodesign.resultsStudio.loading")}
          </p>
        ))}
    </section>
  )
}

/** Keep outputs next to the original top-level row, outside all nested disclosures. */
export function AnalysisAttachments({
  node,
  ...props
}: Props & { node: AgentElementNode }) {
  return analysisRunsForRow(node).map((run) => (
    <AnalysisAttachment
      key={`${props.sessionId}:${run.task_id}:${run.id}`}
      {...props}
      run={run}
    />
  ))
}
