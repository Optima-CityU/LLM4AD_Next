import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  BookOpen,
  Brain,
  Crosshair,
  FileChartColumn,
  GitBranch,
  RefreshCw,
  Sparkles,
} from "lucide-react"
import { useId, useState } from "react"
import { useTranslation } from "react-i18next"

import type { TaskResponse } from "@/client"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { isAutoDesignExecutionLocked } from "@/lib/autoDesign"
import { analysisKey } from "@/lib/autoDesignScripts"
import {
  type DesignCandidate,
  type DesignChildRequest,
  type DesignResults,
  type DesignStudioProps,
  getDesignResults,
} from "@/lib/autoDesignStudio"
import { DesignAnalysisEvidence } from "./DesignAnalysisEvidence"
import { finite } from "./DesignAnalysisModel"
import DesignAnalysisPerformance from "./DesignAnalysisPerformance"
import DesignAnalysisScripts from "./DesignAnalysisScripts"
import "./DesignAnalysis.css"

type AnalysisProps = DesignStudioProps & { processing?: boolean }
type PaneProps = AnalysisProps & { task: TaskResponse }
const empty: DesignResults = { candidates: [], has_best_code: false }

function Findings({
  session,
  task,
  artifacts,
  onDiscuss,
  busy,
  rows,
  locate,
}: PaneProps & {
  rows: DesignCandidate[]
  locate: (row: DesignCandidate) => void
}) {
  const { t } = useTranslation()
  const findings = artifacts.analysis_findings ?? []
  if (!findings.length)
    return (
      <p className="da-muted">{t("autodesign.resultsStudio.noFindings")}</p>
    )
  return (
    <section
      className="da-findings"
      aria-label={t("autodesign.resultsStudio.interpretation")}
    >
      {findings.map((finding) => {
        const linked = rows.filter((row) =>
          finding.evidence.some(
            (source) => !source.stale && source.candidate_id === row.id,
          ),
        )
        return (
          <article key={finding.id} data-design-finding={finding.id}>
            <div className="da-row">
              <div className="da-interpretation">
                <strong>{t("autodesign.resultsStudio.sourceFinding")}</strong>
                <span className="da-prose">
                  <b>{finding.title}</b> {finding.detail}
                </span>
              </div>
              <button
                type="button"
                className="da-actions da-link"
                disabled={busy || !onDiscuss}
                onClick={() =>
                  onDiscuss?.(
                    t("autodesign.resultsStudio.prompts.memory", {
                      task: task.id,
                      id: finding.id,
                      title: finding.title,
                    }),
                    t("autodesign.resultsStudio.discussionMemory", {
                      title: finding.title,
                    }),
                  )
                }
              >
                <Brain />
                {t("autodesign.resultsStudio.remember")}
              </button>
            </div>
            <div className="da-links">
              {linked.map((row) => (
                <button
                  type="button"
                  key={row.id}
                  className="da-link"
                  data-design-locate={row.id}
                  onClick={() => locate(row)}
                >
                  <Crosshair />
                  {t("autodesign.resultsStudio.locate", {
                    name: row.name || row.id,
                  })}
                </button>
              ))}
              {finding.evidence.length ? (
                finding.evidence.map((source, index) => (
                  <DesignAnalysisEvidence
                    key={JSON.stringify([index, source])}
                    source={source}
                    taskId={task.id}
                    sessionId={session.id}
                  />
                ))
              ) : (
                <span className="da-muted">
                  {t("autodesign.resultsStudio.noEvidence")}
                </span>
              )}
            </div>
            {finding.evidence.some((source) => source.stale) && (
              <p className="da-warning">
                {t("autodesign.resultsStudio.stale")}
              </p>
            )}
          </article>
        )
      })}
    </section>
  )
}

function AnalysisPane(props: PaneProps) {
  const {
    session,
    task,
    context,
    artifacts,
    onDiscuss,
    onChild,
    onReports,
    onMemory,
  } = props
  const { t } = useTranslation()
  const client = useQueryClient()
  const group = useId()
  const [seed, setSeed] = useState<DesignChildRequest["seed"]>("input")
  const [selection, setSelection] = useState<string[]>([])
  const monitoring = isAutoDesignExecutionLocked(task.status)
  const locked = !!(
    monitoring ||
    context.editing_locked ||
    context.running_task_id ||
    context.family?.some((v) => isAutoDesignExecutionLocked(v.status))
  )
  const busy = props.busy || locked
  const query = useQuery({
    queryKey: ["autodesign", "measurements", session.id, task.id, task.status],
    queryFn: () => getDesignResults(session.id, task.id),
    refetchInterval: monitoring ? 10000 : false,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const results = query.data ?? empty
  const suggestions = artifacts.optimization_plan ?? []
  // Replacing a suggestion under the same id invalidates the earlier opt-in.
  const selected = suggestions.filter((item) =>
    selection.includes(JSON.stringify(item)),
  )
  const hasBest = !!results.has_best_code && !query.isError
  const hasFindings = !!artifacts.analysis_findings?.length
  const failed = task.status === "failed"
  const measured = results.candidates.some(
    (row) =>
      !row.error &&
      (finite(row.score) || Object.values(row.metrics).some(finite)),
  )
  const stage = (
    prompt: "analyze" | "plan" | "failure" | "checkRecords",
    label: "analyze" | "requestPlan" | "discussFailure" | "checkRecords",
  ) => {
    if (!busy)
      onDiscuss?.(
        t(`autodesign.resultsStudio.prompts.${prompt}`, { task: task.id }),
        t(`autodesign.resultsStudio.${label}`),
      )
  }
  const analyze = () => stage("analyze", "analyze")
  const requestPlan = () => stage("plan", "requestPlan")
  const retry = () => {
    void query.refetch()
    void client.invalidateQueries({
      queryKey: analysisKey({ sessionId: session.id, taskId: task.id }),
    })
  }
  const action = query.isError
    ? "retry"
    : query.isPending
      ? "loading"
      : selected.length
        ? "createSelected"
        : suggestions.length
          ? "viewPlan"
          : failed
            ? "discussFailure"
            : !measured
              ? "checkRecords"
              : hasFindings
                ? "requestPlan"
                : "analyze"
  function primary(review: () => void) {
    switch (action) {
      case "retry":
        return retry()
      case "viewPlan":
        return review()
      case "createSelected":
        return onChild({ taskId: task.id, seed, suggestions: selected })
      case "requestPlan":
        return requestPlan()
      case "discussFailure":
        return stage("failure", "discussFailure")
      case "checkRecords":
        return stage("checkRecords", "checkRecords")
      case "analyze":
        return analyze()
    }
  }
  const renderAction = (review: () => void) => (
    <Button
      type="button"
      size="sm"
      className="da-primary"
      data-testid={
        action === "createSelected"
          ? "design-create-child"
          : "design-analysis-primary"
      }
      data-design-action={action}
      disabled={
        action === "loading" ||
        (action === "retry"
          ? query.isFetching
          : action !== "viewPlan" &&
            (busy ||
              (action === "createSelected"
                ? seed === "best" && !hasBest
                : !onDiscuss)))
      }
      onClick={() => primary(review)}
    >
      {action === "createSelected" ? (
        <GitBranch />
      ) : action === "retry" ? (
        <RefreshCw />
      ) : action !== "viewPlan" ? (
        <Sparkles />
      ) : null}
      {t(`autodesign.resultsStudio.${action}`, { count: selected.length })}
      {action === "viewPlan" && <ArrowRight />}
    </Button>
  )
  return (
    <div className="da-root" data-testid="design-analysis">
      {locked && (
        <p role="status" className="da-note">
          {t(
            monitoring
              ? "autodesign.resultsStudio.monitor"
              : "autodesign.resultsStudio.locked",
          )}
        </p>
      )}
      <DesignAnalysisPerformance
        taskId={task.id}
        sessionId={session.id}
        family={context.family ?? []}
        results={results}
        failed={failed}
        hasMeasurements={measured}
        pending={query.isPending}
        unavailable={query.isError}
        renderAction={renderAction}
        artifacts={artifacts}
        selectedCount={selected.length}
        onFocusNode={props.onFocusNode}
        onDiscuss={onDiscuss}
        busy={busy}
        renderFindings={(locate) => (
          <>
            <Findings
              {...props}
              busy={busy}
              rows={results.candidates}
              locate={locate}
            />
            <DesignAnalysisScripts
              sessionId={session.id}
              taskId={task.id}
              processing={Boolean(props.processing)}
              onDiscuss={busy ? undefined : onDiscuss}
            />
          </>
        )}
        suggestions={
          <section className="da-plan" data-testid="design-suggestions">
            {suggestions.map((item) => {
              const token = JSON.stringify(item)
              const settings =
                !!item.config_patch && Object.keys(item.config_patch).length > 0
              return (
                <article key={item.id} className="da-suggestion">
                  <label htmlFor={group + item.id}>
                    <Checkbox
                      id={group + item.id}
                      checked={selection.includes(token)}
                      data-design-suggestion={item.id}
                      onCheckedChange={(checked) =>
                        setSelection((prev) =>
                          checked
                            ? [...prev, token]
                            : prev.filter((k) => k !== token),
                        )
                      }
                    />
                    {item.title}
                  </label>
                  <details>
                    <summary>
                      {t(
                        settings
                          ? "autodesign.resultsStudio.parameter"
                          : "autodesign.resultsStudio.strategy",
                      )}
                    </summary>
                    <p className="da-prose">{item.detail}</p>
                    {item.paths?.map((path) => (
                      <code className="da-path" key={path}>
                        {path}
                      </code>
                    ))}
                    {settings && (
                      <pre className="da-code">
                        {JSON.stringify(item.config_patch, null, 2)}
                      </pre>
                    )}
                  </details>
                </article>
              )
            })}
            {suggestions.length ? (
              <fieldset className="da-seeds">
                <legend>{t("autodesign.resultsStudio.seed")}</legend>
                <label>
                  <input
                    type="radio"
                    name={group}
                    value="input"
                    checked={seed === "input"}
                    onChange={() => setSeed("input")}
                  />
                  {t("autodesign.resultsStudio.inputSeed")}
                </label>
                <label>
                  <input
                    type="radio"
                    name={group}
                    value="best"
                    disabled={!hasBest}
                    checked={seed === "best"}
                    onChange={() => setSeed("best")}
                  />
                  {t("autodesign.resultsStudio.bestSeed")}
                </label>
                {!hasBest && (
                  <span className="da-muted">
                    {t("autodesign.resultsStudio.noCode")}
                  </span>
                )}
                <p className="da-muted">
                  {t(
                    selected.length > 0
                      ? "autodesign.resultsStudio.childHint"
                      : "autodesign.resultsStudio.carry",
                  )}
                </p>
              </fieldset>
            ) : (
              <p className="da-muted">{t("autodesign.resultsStudio.noPlan")}</p>
            )}
          </section>
        }
        footer={
          <div className="da-footer da-links">
            {action !== "analyze" && (
              <button
                className="da-link"
                type="button"
                disabled={busy || !onDiscuss}
                onClick={analyze}
              >
                <Sparkles />
                {t("autodesign.resultsStudio.analyze")}
              </button>
            )}
            {action !== "requestPlan" && (
              <button
                className="da-link"
                type="button"
                disabled={busy || !onDiscuss}
                onClick={requestPlan}
              >
                {t("autodesign.resultsStudio.requestPlan")}
              </button>
            )}
            <button className="da-link" type="button" onClick={onMemory}>
              <BookOpen />
              {t("autodesign.resultsStudio.memory")}
            </button>
            {onReports && (
              <button className="da-link" type="button" onClick={onReports}>
                <FileChartColumn />
                {t("autodesign.resultsStudio.reports")}
              </button>
            )}
            <button
              className="da-link"
              type="button"
              onClick={retry}
              disabled={query.isFetching}
            >
              <RefreshCw />
              {t("autodesign.resultsStudio.refresh")}
            </button>
          </div>
        }
      />
    </div>
  )
}

export default function DesignAnalysis(props: AnalysisProps) {
  const { t } = useTranslation()
  const task = props.context.task
  if (!task)
    return <p className="da-note">{t("autodesign.resultsStudio.noTask")}</p>
  return (
    <AnalysisPane
      key={`${props.session.id}:${task.id}`}
      {...props}
      task={task}
    />
  )
}
