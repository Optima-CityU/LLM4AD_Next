import { useQuery } from "@tanstack/react-query"
import {
  ChevronDown,
  FileCode2,
  MessageSquareText,
  RefreshCw,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import {
  type AnalysisRun,
  AnalysisUnavailable,
  analysisDetail,
  analysisKey,
  analysisRuns,
} from "@/lib/autoDesignScripts"
import type { DesignStudioProps } from "@/lib/autoDesignStudio"
import { AnalysisScriptSource, ScriptLocation } from "./AnalysisAttachments"
import { AnalysisFileCard } from "./AnalysisFileCard"
import { DesignAnalysisEvidence, type RunScope } from "./DesignAnalysisEvidence"

const sharedOptions = { retry: false, refetchOnWindowFocus: false, gcTime: 0 }
type Discussion = Pick<DesignStudioProps, "onDiscuss">

function ReadError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="da-row da-warning">
      {t(
        error instanceof AnalysisUnavailable
          ? "autodesign.scripts.expired"
          : "autodesign.scripts.unavailable",
      )}
      <button type="button" className="da-link" onClick={retry}>
        <RefreshCw /> {t("autodesign.resultsStudio.retry")}
      </button>
    </div>
  )
}

function RunDetails({
  scope,
  id,
  onDiscuss,
}: { scope: RunScope; id: string } & Discussion) {
  const { t } = useTranslation()
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [sourceLimit, setSourceLimit] = useState(12)
  const query = useQuery({
    ...sharedOptions,
    queryKey: [...analysisKey(scope), id],
    queryFn: ({ signal }) => analysisDetail(scope, id, signal),
  })
  if (query.isError)
    return <ReadError error={query.error} retry={() => void query.refetch()} />
  const run = query.data
  if (!run) return <p role="status">{t("autodesign.resultsStudio.loading")}</p>
  return (
    <div className="da-script-detail">
      <ScriptLocation run={run} />
      {run.partial && (
        <p className="da-warning">{t("autodesign.scripts.partial")}</p>
      )}
      {run.stdout && (
        <div>
          <strong>{t("autodesign.scripts.stdout")}</strong>
          <pre className="da-code">{run.stdout}</pre>
        </div>
      )}
      {run.stderr && (
        <div>
          <strong className="da-warning">
            {t("autodesign.scripts.stderr")}
          </strong>
          <pre className="da-code">{run.stderr}</pre>
        </div>
      )}
      {run.files.map((file) => (
        <AnalysisFileCard key={file.name} scope={scope} id={id} file={file} />
      ))}
      <details>
        <summary>{t("autodesign.scripts.script")}</summary>
        <AnalysisScriptSource id={run.id} script={run.script} />
      </details>
      <details onToggle={(event) => setSourcesOpen(event.currentTarget.open)}>
        <summary>
          {t("autodesign.scripts.sources", { count: run.source_count })}
        </summary>
        <p className="da-muted">
          {t("autodesign.scripts.snapshot")} <code>{run.snapshot_id}</code>
        </p>
        <div className="da-script-sources">
          {sourcesOpen &&
            run.sources
              .slice(0, sourceLimit)
              .map((source) => (
                <DesignAnalysisEvidence
                  key={JSON.stringify(source)}
                  sessionId={scope.sessionId}
                  taskId={source.task_id ?? scope.taskId}
                  source={source}
                  label={
                    source.task_id && source.task_id !== scope.taskId
                      ? `${source.task_id.slice(0, 8)} · ${source.path}`
                      : source.path
                  }
                />
              ))}
          {run.sources.length > sourceLimit && (
            <button
              type="button"
              className="da-link"
              onClick={() => setSourceLimit(sourceLimit + 24)}
            >
              {t("autodesign.scripts.moreSources")}
            </button>
          )}
        </div>
      </details>
      <button
        type="button"
        className="da-link"
        disabled={!onDiscuss}
        onClick={() =>
          onDiscuss?.(
            t("autodesign.scripts.prompt", { task: scope.taskId, id: run.id }),
            `${t("autodesign.scripts.reuse")} · ${run.label}`,
          )
        }
      >
        <MessageSquareText />
        {t("autodesign.scripts.reuse")}
      </button>
    </div>
  )
}

function RunHeading({ run }: { run: AnalysisRun }) {
  const { t, i18n } = useTranslation()
  const date = new Date(run.created_at)
  return (
    <>
      <span className={run.status === "completed" ? "da-gain" : "da-warning"}>
        {t(`autodesign.scripts.states.${run.status}`)}
      </span>
      <strong>{run.label || t("autodesign.scripts.script")}</strong>
      <span className="da-script-meta">
        {run.cached && <span>{t("autodesign.scripts.cached")}</span>}
        {run.files.length > 0 && (
          <span>
            {t("autodesign.scripts.files", { count: run.files.length })}
          </span>
        )}
        <span>
          {run.duration_ms < 1000
            ? `${Math.round(run.duration_ms)} ms`
            : t("autodesign.resultsStudio.seconds", {
                value: (run.duration_ms / 1000).toFixed(1),
              })}
        </span>
        <time
          dateTime={run.created_at}
          title={date.toLocaleString(i18n.language)}
        >
          {date.toLocaleString(i18n.language, {
            month: "numeric",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </time>
      </span>
      <ChevronDown className="da-chevron" />
    </>
  )
}

/** Read only the current experiment's history and load each result on demand. */
export default function DesignAnalysisScripts({
  processing,
  onDiscuss,
  ...scope
}: RunScope & { processing: boolean } & Discussion) {
  const { t } = useTranslation()
  const [selection, setSelection] = useState("")
  const [limit, setLimit] = useState(3)
  const wasProcessing = useRef(processing)
  const { data, isError, error, refetch } = useQuery({
    ...sharedOptions,
    queryKey: analysisKey(scope),
    queryFn: ({ signal }) => analysisRuns(scope, signal),
    refetchInterval: processing ? 6000 : false,
  })
  useEffect(() => {
    if (!processing && wasProcessing.current) void refetch()
    wasProcessing.current = processing
  }, [processing, refetch])
  if (isError) return <ReadError error={error} retry={() => void refetch()} />
  if (!data?.length) return null
  return (
    <section className="da-scripts" data-testid="analysis-scripts">
      <h3>
        <FileCode2 /> {t("autodesign.scripts.title")} · {data.length}
      </h3>
      {data.slice(0, limit).map((run) => {
        const open = selection === run.id
        return (
          <article key={run.id}>
            <button
              type="button"
              className="da-script-trigger"
              aria-expanded={open}
              onClick={() => setSelection(open ? "" : run.id)}
            >
              <RunHeading run={run} />
            </button>
            {open && (
              <RunDetails scope={scope} id={run.id} onDiscuss={onDiscuss} />
            )}
          </article>
        )
      })}
      {limit < data.length && (
        <button
          type="button"
          className="da-link"
          onClick={() => setLimit(limit + 5)}
        >
          {t("autodesign.scripts.more")}
        </button>
      )}
    </section>
  )
}
