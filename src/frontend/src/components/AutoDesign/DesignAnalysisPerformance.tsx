import { useQuery } from "@tanstack/react-query"
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChartColumn,
  ChartLine,
  ChartSpline,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FolderClosed,
  GitCompareArrows,
  Lightbulb,
  MessageSquareText,
  ScatterChart,
  SlidersHorizontal,
  TriangleAlert,
} from "lucide-react"
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { TaskResponse } from "@/client"
import { Button } from "@/components/ui/button"
import {
  type DesignCandidate,
  type DesignResults,
  type DesignStudioProps,
  getDesignResults,
} from "@/lib/autoDesignStudio"
import { DesignAnalysisEvidence, type RunScope } from "./DesignAnalysisEvidence"
import {
  analysisAxes,
  baselineChange,
  compareWinners,
  direction,
  finite,
  formatValue,
  generationPoints,
  type Metric,
  measured,
  unit,
  winner,
} from "./DesignAnalysisModel"
import DesignAnalysisPlot, {
  MetricPicker,
  metricCaption,
} from "./DesignAnalysisPlot"
import DesignPopulation from "./DesignPopulation"

type AnalysisProps = RunScope &
  Pick<DesignStudioProps, "artifacts" | "onDiscuss" | "onFocusNode"> & {
    renderAction: (review: () => void) => ReactNode
    selectedCount: number
    footer: ReactNode
    suggestions: ReactNode
    renderFindings: (locate: (row: DesignCandidate) => void) => ReactNode
    busy: boolean
    hasMeasurements: boolean
    pending: boolean
    unavailable: boolean
    results: DesignResults
    family: TaskResponse[]
    failed: boolean
  }
type ComparisonProps = Pick<
  AnalysisProps,
  "sessionId" | "taskId" | "results" | "family"
> & { metric: Metric }

function Direction({
  results,
  metric,
}: {
  results: DesignResults
  metric: Metric
}) {
  const { t } = useTranslation()
  const mode = direction(results, metric)
  return (
    <span className="da-direction">
      {mode === "min" ? <ArrowDown /> : mode === "max" ? <ArrowUp /> : null}
      {t(`autodesign.resultsStudio.${mode}`)}
    </span>
  )
}

function Comparison({
  results,
  sessionId,
  taskId,
  family,
  metric,
}: ComparisonProps) {
  const { t } = useTranslation()
  const [reference, setReference] = useState("")
  const versions = family.filter(
    (v) => v.id !== taskId && v.status !== "uninitialized",
  )
  const member = versions.find((v) => v.id === reference)
  const query = useQuery({
    queryKey: [
      "autodesign",
      "measurements",
      sessionId,
      member?.id,
      member?.status,
    ],
    enabled: !!member,
    queryFn: () => getDesignResults(sessionId, member!.id),
    retry: false,
    refetchOnWindowFocus: false,
  })
  if (!versions.length) return null
  const comparison =
    member && query.data ? compareWinners(results, query.data, metric) : null
  const suffix = unit(results, metric)
  return (
    <section className="da-compare">
      <div className="da-row">
        <h3>
          <GitCompareArrows />
          {t("autodesign.resultsStudio.compare")}
        </h3>
        <select
          className="da-select da-actions"
          value={member?.id ?? ""}
          aria-label={t("autodesign.resultsStudio.compare")}
          onChange={(event) => setReference(event.target.value)}
        >
          <option value="">
            {t("autodesign.resultsStudio.chooseVersion")}
          </option>
          {versions.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name} · {v.tag || v.id.slice(0, 8)}
            </option>
          ))}
        </select>
      </div>
      {member &&
        (query.isError ? (
          <div className="da-row" role="alert">
            {t("autodesign.resultsStudio.loadError")}
            <Button
              type="button"
              variant="link"
              onClick={() => void query.refetch()}
            >
              {t("autodesign.resultsStudio.retry")}
            </Button>
          </div>
        ) : query.isFetching ? (
          <p role="status">{t("autodesign.resultsStudio.loading")}</p>
        ) : (
          comparison &&
          ("error" in comparison ? (
            <p role="status" className="da-note">
              {t(`autodesign.resultsStudio.${comparison.error}`)}
            </p>
          ) : (
            <div data-testid="design-comparison">
              <p className="da-muted">
                {t("autodesign.resultsStudio.comparable")} ·{" "}
                {metricCaption(metric, t)} {suffix}
              </p>
              <dl className="da-values">
                <div>
                  <dt>{t("autodesign.resultsStudio.thisRun")}</dt>
                  <dd>{comparison.value}</dd>
                </div>
                <div>
                  <dt>{t("autodesign.resultsStudio.reference")}</dt>
                  <dd>{comparison.other}</dd>
                </div>
                <div>
                  <dt>{t("autodesign.resultsStudio.difference")}</dt>
                  <dd>
                    {comparison.difference > 0 ? "+" : ""}
                    {formatValue(comparison.difference)}
                  </dd>
                </div>
              </dl>
            </div>
          ))
        ))}
    </section>
  )
}

function Logs({
  results,
  failed,
  ...scope
}: RunScope & { results: DesignResults; failed: boolean }) {
  const { t } = useTranslation()
  const errors = results.failures ?? []
  const logs = results.logs ?? []
  if (
    !errors.length &&
    !logs.length &&
    !failed &&
    !results.candidates.some((row) => row.error)
  )
    return null
  return (
    <section className="da-logs">
      <h3>{t("autodesign.resultsStudio.logs")}</h3>
      {errors.length > 0 && (
        <ul className="da-errors">
          {errors.map((error, i) => (
            <li key={i}>
              <TriangleAlert />
              {error}
            </li>
          ))}
        </ul>
      )}
      {logs.length ? (
        <div className="da-links">
          {logs.map((source) => (
            <DesignAnalysisEvidence
              {...scope}
              key={source.path}
              source={source}
            />
          ))}
        </div>
      ) : (
        <p className="da-muted">{t("autodesign.resultsStudio.noLogs")}</p>
      )}
    </section>
  )
}

function CandidateDetail({
  row,
  results,
  metric,
  pareto,
  onFocusNode,
  onDiscuss,
  busy,
  ...scope
}: RunScope &
  Pick<AnalysisProps, "results" | "onFocusNode" | "onDiscuss" | "busy"> & {
    row: DesignCandidate
    metric: Metric
    pareto: boolean
  }) {
  const { t } = useTranslation()
  const value = measured(row, metric)
  const suffix = unit(results, metric)
  const previous =
    !pareto &&
    direction(results, metric) !== "unknown" &&
    finite(row.generation)
      ? generationPoints(results, metric).find(
          (p) => p.x === Number(row.generation) - 1,
        )
      : undefined
  const delta = previous && finite(value) ? value - previous.y : undefined
  return (
    <section className="da-detail" data-design-detail={row.id}>
      <div className="da-row">
        <strong>
          {finite(row.generation)
            ? t("autodesign.resultsStudio.generationNumber", {
                value: row.generation,
              })
            : t("autodesign.resultsStudio.candidate")}
        </strong>
        {value !== undefined && (
          <b className="da-reading" title={String(value)}>
            {formatValue(value)} {suffix}
          </b>
        )}
        <span className="da-id">
          {row.name || row.id}
          {row.name && row.name !== row.id && <code> · {row.id}</code>}
        </span>
        <button
          type="button"
          className="da-discuss da-actions"
          data-testid="design-discuss-point"
          disabled={busy || !onDiscuss}
          onClick={() =>
            onDiscuss?.(
              t("autodesign.resultsStudio.prompts.point", {
                id: row.id,
                name: row.name,
                task: scope.taskId,
              }),
              t("autodesign.resultsStudio.discussionPoint", {
                name: row.name || row.id,
              }),
            )
          }
        >
          <MessageSquareText />
          {t("autodesign.resultsStudio.discuss")}
        </button>
      </div>
      {row.error && <p className="da-warning da-prose">{row.error}</p>}
      <div className="da-links">
        {previous && finite(delta) && (
          <span>
            {t("autodesign.resultsStudio.previousDelta", {
              generation: previous.x,
            })}{" "}
            {delta > 0 ? "+" : ""}
            {formatValue(delta)} {suffix}
          </span>
        )}
        {row.evidence && (
          <DesignAnalysisEvidence
            {...scope}
            key={JSON.stringify(row.evidence)}
            label={t("autodesign.resultsStudio.selectedRecord")}
            source={row.evidence}
          />
        )}
        {onFocusNode && (
          <button
            className="da-link"
            type="button"
            data-testid="design-inspect"
            onClick={() => onFocusNode(row.id)}
          >
            {t("autodesign.resultsStudio.inspect")}
            <ArrowUpRight />
          </button>
        )}
      </div>
    </section>
  )
}

function Observation({
  row,
  results,
  onParent,
}: {
  row: DesignCandidate
  results: DesignResults
  onParent: (row: DesignCandidate) => void
}) {
  const { t } = useTranslation()
  return (
    <div>
      <div className="da-observation" data-design-observations={row.id}>
        <strong>{t("autodesign.resultsStudio.observation")}</strong>
        <div className="da-observed">
          {Object.entries(row.metrics).map(([key, v]) => (
            <span key={key}>
              {metricCaption(key, t)}{" "}
              <b>
                {finite(v) ? v : "—"} {unit(results, key)}
              </b>
              <Direction results={results} metric={key} />
            </span>
          ))}
          <span>
            {t("autodesign.resultsStudio.fitness")}{" "}
            <b>{measured(row, null) ?? "—"}</b>
            <Direction results={results} metric={null} />
          </span>
        </div>
      </div>
      {!!row.parent_ids?.length && (
        <div className="da-row da-parents">
          <span className="da-muted">
            {t("autodesign.resultsStudio.parents")}
          </span>
          {row.parent_ids.map((id) => {
            const parent = results.candidates.find((c) => c.id === id)
            return parent ? (
              <button
                type="button"
                key={id}
                className="da-link"
                onClick={() => onParent(parent)}
              >
                {parent.name || id}
              </button>
            ) : (
              <code key={id}>{id}</code>
            )
          })}
        </div>
      )}
    </div>
  )
}

function Summary({
  results,
  metric,
  pick,
}: {
  results: DesignResults
  metric: Metric
  pick: (row: DesignCandidate) => void
}) {
  const { t } = useTranslation()
  const best = winner(results)
  const change = baselineChange(results, metric)
  const value = measured(best, metric)
  const count =
    results.successful ??
    results.candidates.filter(
      (row) =>
        !row.error &&
        (finite(row.score) || Object.values(row.metrics).some(finite)),
    ).length
  const generations = new Set(
    results.candidates.map((c) => c.generation).filter(finite),
  ).size
  const hasDuration =
    finite(results.duration_seconds) && results.duration_seconds >= 0
  return (
    <dl className="da-summary">
      <div>
        <dt>{t("autodesign.resultsStudio.best")}</dt>
        <dd>
          {best ? (
            <button
              className="da-best"
              type="button"
              title={best.name || best.id}
              aria-label={best.name || best.id}
              onClick={() => pick(best)}
            >
              {formatValue(value)}{" "}
              {value !== undefined && <small>{unit(results, metric)}</small>}
            </button>
          ) : (
            "—"
          )}
        </dd>
      </div>
      {change !== undefined && (
        <div>
          <dt>{t("autodesign.resultsStudio.improvement")}</dt>
          <dd
            title={`${change}%`}
            className={
              (direction(results, metric) === "min" ? change < 0 : change > 0)
                ? "da-gain"
                : undefined
            }
          >
            {change > 0 ? "+" : ""}
            {formatValue(
              Math.abs(change) >= 0.1 ? Number(change.toFixed(1)) : change,
            )}
            <small>%</small>
          </dd>
        </div>
      )}
      <div>
        <dt>{t("autodesign.resultsStudio.measured")}</dt>
        <dd>
          {count} {finite(results.total) && <small>/ {results.total}</small>}
        </dd>
      </div>
      {generations > 0 && (
        <div>
          <dt>{t("autodesign.resultsStudio.generations")}</dt>
          <dd>{generations}</dd>
        </div>
      )}
      {hasDuration && (change === undefined || !generations) && (
        <div>
          <dt>{t("autodesign.resultsStudio.elapsed")}</dt>
          <dd>
            {t("autodesign.resultsStudio.seconds", {
              value: formatValue(results.duration_seconds),
            })}
          </dd>
        </div>
      )}
    </dl>
  )
}

type FoldKey = "trend" | "population" | "actions" | "records"
type FoldProps = {
  name: FoldKey
  open: boolean
  toggle: () => void
  icon: ReactNode
  title: string
  summary?: ReactNode
  tool?: ReactNode
  children: ReactNode
}

function Fold({
  name,
  open,
  toggle,
  icon,
  title,
  summary,
  tool,
  children,
}: FoldProps) {
  const id = useId()
  return (
    <section className="da-fold" data-design-section={name}>
      <div className="da-fold-head">
        <h3>
          <button
            type="button"
            data-design-fold={name}
            aria-expanded={open}
            aria-controls={id}
            onClick={toggle}
            className="da-trigger"
          >
            {icon}
            <span className="da-fold-title" title={title}>
              {title}
            </span>
            {summary && <span className="da-fold-meta">{summary}</span>}
            <ChevronDown className="da-chevron" />
          </button>
        </h3>
        {open && tool}
      </div>
      <div id={id} hidden={!open} className="da-fold-content">
        {children}
      </div>
    </section>
  )
}

function Guide({
  results,
  metric,
  failed,
  hasMeasurements,
  unavailable,
  pending,
  selectedCount,
  artifacts,
  children,
}: Pick<
  AnalysisProps,
  | "results"
  | "failed"
  | "hasMeasurements"
  | "unavailable"
  | "pending"
  | "selectedCount"
  | "artifacts"
> & { metric: Metric; children: ReactNode }) {
  const { t } = useTranslation()
  const value = measured(winner(results), metric)
  const label = metricCaption(metric, t)
  const suffix = unit(results, metric)
  const withUnit = (v: number) =>
    [formatValue(v), suffix].filter(Boolean).join(" ")
  const baseline = metric !== null ? results.baseline?.[metric] : undefined
  const delta =
    finite(value) &&
    finite(baseline) &&
    baselineChange(results, metric) !== undefined
      ? value - baseline
      : undefined
  const finding = artifacts.analysis_findings?.find(
    (item) =>
      item.evidence.length > 0 && !item.evidence.some((ref) => ref.stale),
  )
  const warning = unavailable || failed
  function title() {
    if (pending) return t("autodesign.resultsStudio.title")
    if (unavailable) return t("autodesign.resultsStudio.loadError")
    if (failed) return t("autodesign.resultsStudio.failed")
    if (!hasMeasurements) return t("autodesign.resultsStudio.noData")
    if (!finite(value)) return t("autodesign.resultsStudio.measurementsReady")
    if (!finite(delta))
      return t("autodesign.resultsStudio.bestValue", {
        metric: label,
        value: withUnit(value),
      })
    if (delta === 0)
      return t("autodesign.resultsStudio.sameBaseline", { metric: label })
    return t(
      delta > 0
        ? "autodesign.resultsStudio.rise"
        : "autodesign.resultsStudio.drop",
      { metric: label, value: withUnit(Math.abs(delta)) },
    )
  }
  const heading = title()
  const hint =
    pending || unavailable
      ? null
      : failed
        ? t("autodesign.resultsStudio.failedHint")
        : selectedCount
          ? t("autodesign.resultsStudio.selectionHint")
          : !hasMeasurements
            ? null
            : finding
              ? [finding.title, finding.detail].join(" · ")
              : t("autodesign.resultsStudio.recordedHint")
  return (
    <div className="da-toolbar" data-warning={warning || undefined}>
      <span className="da-guide-icon">
        {warning ? <TriangleAlert /> : <ChartSpline />}
      </span>
      <div className="da-guidance">
        <strong title={heading} role={warning ? "alert" : undefined}>
          {heading}
        </strong>
        {hint && <p title={hint}>{hint}</p>}
      </div>
      {children}
    </div>
  )
}

const pageSize = 6

export default function DesignAnalysisPerformance({
  results,
  family,
  failed,
  hasMeasurements,
  pending,
  unavailable,
  renderAction,
  artifacts,
  selectedCount,
  suggestions,
  renderFindings,
  footer,
  onDiscuss,
  busy,
  onFocusNode,
  ...scope
}: AnalysisProps) {
  const { t } = useTranslation()
  const [chosen, setChosen] = useState<Metric>()
  const [axis, setAxis] = useState<Metric>()
  const [selected, setSelected] = useState<string>()
  const [generation, setGeneration] = useState("")
  const [filter, setFilter] = useState("all")
  const reader = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState({
    trend: true,
    population: true,
    actions: true,
    records: false,
  })
  const [destination, setDestination] = useState<"trend" | "actions">()
  function fold(name: FoldKey) {
    return {
      name,
      open: open[name],
      toggle: () => setOpen((prev) => ({ ...prev, [name]: !prev[name] })),
    }
  }
  function reveal(name: "trend" | "actions") {
    setOpen((prev) => ({ ...prev, [name]: true }))
    setDestination(name)
  }
  useLayoutEffect(() => {
    if (!destination) return
    const pane = reader.current
    const section = pane?.querySelector<HTMLElement>(
      `[data-design-section="${destination}"]`,
    )
    if (pane && section) {
      const target =
        section.querySelector<HTMLElement>(
          destination === "actions"
            ? "[data-design-suggestion]"
            : "[data-design-point][aria-pressed=true]",
        ) ?? section.querySelector<HTMLElement>("[data-design-fold]")
      pane.scrollTop +=
        section.getBoundingClientRect().top - pane.getBoundingClientRect().top
      target?.focus({ preventScroll: true })
    }
    setDestination(undefined)
  }, [destination])
  const { options, metric, horizontalOptions, horizontal, pareto, front } =
    analysisAxes(results, chosen, axis)
  const rows = results.candidates
  const errors = rows.filter((row) => row.error)
  const candidates =
    filter === "pareto" && pareto
      ? front
      : filter === "errors" && errors.length
        ? errors
        : rows
  const generations = Array.from(
    new Set(candidates.map((row) => row.generation).filter(finite)),
  ).sort((a, b) => a - b)
  const generationValue = generations.some(
    (value) => String(value) === generation,
  )
    ? generation
    : ""
  const visible = generationValue
    ? candidates.filter((c) => c.generation === Number(generationValue))
    : candidates
  const best = winner(results)
  const selectedRow =
    visible.find((row) => row.id === selected) ??
    (best && visible.includes(best) && (!pareto || best.pareto)
      ? best
      : (visible.find((row) => row.pareto && !row.error) ??
        visible.find((row) => !row.error) ??
        visible[0]))
  const pages = Math.ceil(visible.length / pageSize)
  const page = selectedRow
    ? Math.floor(visible.indexOf(selectedRow) / pageSize)
    : 0
  function choosePage(index: number) {
    setSelected(visible[index * pageSize]?.id)
  }
  function changeFilter(value: string) {
    setFilter(value)
    setGeneration("")
    setSelected(undefined)
  }
  function pick(row: DesignCandidate, keepFilters = false) {
    if (!keepFilters) changeFilter("all")
    setSelected(row.id)
  }
  const metricLabel = metricCaption(metric, t)
  const urgent = failed || !hasMeasurements
  function locate(row: DesignCandidate, keepFilters = false) {
    pick(row, keepFilters)
    reveal("trend")
  }
  const values = selectedRow
    ? Object.values(selectedRow.metrics).filter(finite).length +
      Number(finite(measured(selectedRow, null)))
    : 0
  const metricTitle = pareto
    ? t("autodesign.resultsStudio.frontTitle")
    : t("autodesign.resultsStudio.trendTitle", { metric: metricLabel })
  return (
    <>
      <Guide
        results={results}
        metric={metric}
        failed={failed}
        hasMeasurements={hasMeasurements}
        pending={pending}
        unavailable={unavailable}
        selectedCount={selectedCount}
        artifacts={artifacts}
      >
        {renderAction(() => reveal("actions"))}
      </Guide>
      <div
        ref={reader}
        className="da-scroll"
        data-testid="design-analysis-reader"
      >
        <Fold
          {...fold("trend")}
          icon={pareto ? <ScatterChart /> : <ChartLine />}
          title={
            hasMeasurements
              ? metricTitle
              : failed || results.failures?.length
                ? t("autodesign.resultsStudio.logs")
                : t("autodesign.resultsStudio.performance")
          }
          summary={
            hasMeasurements && <Direction results={results} metric={metric} />
          }
          tool={
            hasMeasurements &&
            !pareto &&
            options.length > 1 && (
              <span
                className="da-metric-picker"
                title={t("autodesign.resultsStudio.metric")}
              >
                <SlidersHorizontal />
                <MetricPicker
                  results={results}
                  metrics={options}
                  metric={metric}
                  onChange={setChosen}
                />
              </span>
            )
          }
        >
          {results.partial && (
            <p className="da-note">
              {t("autodesign.resultsStudio.partial", { shown: rows.length })}
            </p>
          )}
          {urgent && !pending && !unavailable && (
            <Logs {...scope} results={results} failed={failed} />
          )}
          {!hasMeasurements && !pending && !unavailable && !failed && (
            <p className="da-note">
              {t("autodesign.resultsStudio.missingHint")}
            </p>
          )}
          {hasMeasurements && (
            <>
              <section
                className="da-overview"
                data-design-chart={pareto ? "pareto" : "trend"}
              >
                <Summary results={results} metric={metric} pick={pick} />
                {pareto && (
                  <div className="da-row da-x-label">
                    <span>
                      {t("autodesign.resultsStudio.metric")}
                      <MetricPicker
                        results={results}
                        metrics={options}
                        metric={metric}
                        onChange={setChosen}
                      />
                    </span>
                    {horizontalOptions.length > 0 && (
                      <>
                        <span>
                          {t("autodesign.resultsStudio.axis")}
                          <MetricPicker
                            results={results}
                            metrics={horizontalOptions}
                            metric={horizontal}
                            onChange={setAxis}
                            horizontal
                          />
                        </span>
                        <Direction results={results} metric={horizontal} />
                      </>
                    )}
                  </div>
                )}
                <DesignAnalysisPlot
                  results={results}
                  metric={metric}
                  horizontal={horizontal}
                  pareto={pareto}
                  selected={selectedRow?.id}
                  onPick={pick}
                />
              </section>
              {!best && (
                <p className="da-muted">
                  {t("autodesign.resultsStudio.noBest")}
                </p>
              )}
            </>
          )}
          {selectedRow && (
            <CandidateDetail
              {...scope}
              row={selectedRow}
              results={results}
              metric={metric}
              pareto={pareto}
              onDiscuss={onDiscuss}
              busy={busy}
              onFocusNode={onFocusNode}
            />
          )}
        </Fold>
        <Fold
          {...fold("population")}
          title={t("autodesign.population.title")}
          icon={<ChartColumn />}
          summary={
            results.population &&
            (results.population.source === "checkpoint"
              ? finite(results.population.generation)
                ? t("autodesign.population.snapshot", {
                    generation: results.population.generation,
                  })
                : t("autodesign.population.checkpoint")
              : t("autodesign.population.candidates"))
          }
        >
          <DesignPopulation
            metric={metric}
            results={results}
            pending={pending}
            unavailable={unavailable}
          />
        </Fold>
        <Fold
          {...fold("actions")}
          title={t("autodesign.resultsStudio.actions")}
          icon={<Lightbulb />}
          summary={t("autodesign.resultsStudio.actionCount", {
            count: selectedCount,
            total: artifacts.optimization_plan?.length ?? 0,
          })}
        >
          {suggestions}
        </Fold>
        <Fold
          {...fold("records")}
          title={t("autodesign.resultsStudio.records")}
          icon={<FolderClosed />}
          summary={t("autodesign.resultsStudio.recordsMeta")}
        >
          <div className="da-facts">
            {selectedRow && values > 0 && (
              <Observation
                row={selectedRow}
                results={results}
                onParent={locate}
              />
            )}
            {renderFindings(locate)}
          </div>
          {rows.length > 0 && (
            <>
              <section className="da-explorer">
                <div className="da-row">
                  <h3>
                    {t("autodesign.resultsStudio.candidates")} ·{" "}
                    {visible.length}
                  </h3>
                  <div className="da-row da-actions">
                    {!!generations.length && (
                      <select
                        className="da-select"
                        aria-label={t("autodesign.resultsStudio.generation")}
                        value={generationValue}
                        onChange={(e) => {
                          setGeneration(e.target.value)
                          setSelected(undefined)
                        }}
                      >
                        <option value="">
                          {t("autodesign.resultsStudio.allGenerations")}
                        </option>
                        {generations.map((v) => (
                          <option key={v} value={v}>
                            {t("autodesign.resultsStudio.generationNumber", {
                              value: v,
                            })}
                          </option>
                        ))}
                      </select>
                    )}
                    {(!!front.length || !!errors.length) && (
                      <select
                        className="da-select"
                        aria-label={t(
                          "autodesign.resultsStudio.candidateFilter",
                        )}
                        value={filter}
                        onChange={(e) => changeFilter(e.target.value)}
                      >
                        <option value="all">
                          {t("autodesign.resultsStudio.all")}
                        </option>
                        {!!front.length && (
                          <option value="pareto">
                            {t("autodesign.resultsStudio.pareto")} ·{" "}
                            {front.length}
                          </option>
                        )}
                        {!!errors.length && (
                          <option value="errors">
                            {t("autodesign.resultsStudio.errors")} ·{" "}
                            {errors.length}
                          </option>
                        )}
                      </select>
                    )}
                  </div>
                </div>
                <div className="da-grid">
                  <div className="da-table">
                    <div className="da-tr da-th">
                      <span>{t("autodesign.resultsStudio.candidate")}</span>
                      <span>{t("autodesign.resultsStudio.generation")}</span>
                      <span title={metricLabel}>{metricLabel}</span>
                    </div>
                    {visible
                      .slice(page * pageSize, (page + 1) * pageSize)
                      .map((row) => (
                        <button
                          type="button"
                          key={row.id}
                          data-design-candidate={row.id}
                          className="da-tr"
                          aria-pressed={selectedRow === row}
                          onClick={() => locate(row, true)}
                        >
                          <span title={row.name || row.id}>
                            {row.name || row.id}
                          </span>
                          <span>{row.generation ?? "—"}</span>
                          <span>
                            {row.error ? (
                              <span className="da-warning">
                                {t("autodesign.resultsStudio.failure")}
                              </span>
                            ) : (
                              formatValue(measured(row, metric))
                            )}
                          </span>
                        </button>
                      ))}
                    {!visible.length && (
                      <p className="da-muted">
                        {t("autodesign.resultsStudio.noMatches")}
                      </p>
                    )}
                    {pages > 1 && (
                      <div className="da-row da-pager">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={!page}
                          aria-label={t("autodesign.resultsStudio.previous")}
                          onClick={() => choosePage(page - 1)}
                        >
                          <ChevronLeft />
                        </Button>
                        <span>
                          {t("autodesign.resultsStudio.page", {
                            current: page + 1,
                            pages,
                          })}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={page + 1 >= pages}
                          aria-label={t("autodesign.resultsStudio.next")}
                          onClick={() => choosePage(page + 1)}
                        >
                          <ChevronRight />
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              </section>
              <Comparison
                {...scope}
                results={results}
                family={family}
                metric={metric}
              />
            </>
          )}
          {results.best_evidence && (
            <div className="da-links">
              <DesignAnalysisEvidence
                {...scope}
                label={t("autodesign.resultsStudio.bestFile")}
                source={results.best_evidence}
              />
            </div>
          )}
          {!urgent && <Logs {...scope} results={results} failed={false} />}
          {footer}
        </Fold>
      </div>
    </>
  )
}
