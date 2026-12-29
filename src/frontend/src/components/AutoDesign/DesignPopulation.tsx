import { useState } from "react"
import { useTranslation } from "react-i18next"

import type {
  DesignResults,
  PopulationDistribution,
  PopulationStats,
} from "@/lib/autoDesignStudio"
import { finite, formatValue, type Metric, unit } from "./DesignAnalysisModel"
import { MetricPicker, metricCaption } from "./DesignAnalysisPlot"
import "./DesignPopulation.css"

type Props = {
  results: DesignResults
  metric: Metric
  pending: boolean
  unavailable: boolean
}

type View = "distribution" | "islands" | "generations"

function labelFor(stats: PopulationStats) {
  return stats.min !== stats.max &&
    formatValue(stats.min) === formatValue(stats.max)
    ? (value: number | null) => (finite(value) ? String(value) : "—")
    : formatValue
}

/** Use one domain for all five-number summaries in a comparison. */
function Interval({
  row,
  domain,
}: {
  row: PopulationStats
  domain: PopulationStats
}) {
  const { min, max, median, q1, q3 } = row
  const { min: low, max: high } = domain
  if (
    !finite(min) ||
    !finite(max) ||
    !finite(median) ||
    !finite(low) ||
    !finite(high) ||
    !finite(q1) ||
    !finite(q3)
  )
    return null
  const factor = finite(high - low) ? 1 : 2
  const position = (x: number) =>
    low === high
      ? 50
      : ((x / factor - low / factor) / (high / factor - low / factor)) * 100
  const range = (a: number, b: number) => ({
    left: `${position(a)}%`,
    width: `${position(b) - position(a)}%`,
  })
  return (
    <span className="dp-interval" aria-hidden="true">
      <span className="dp-extent" style={range(min, max)} />
      <span className="dp-box" style={range(q1, q3)} />
      <span className="dp-median" style={{ left: `${position(median)}%` }} />
    </span>
  )
}

function Histogram({ data }: { data: PopulationDistribution }) {
  const { t } = useTranslation()
  const [active, setActive] = useState<number>()
  const label = labelFor(data)
  const peak = Math.max(1, ...data.bins.map((bin) => bin.count))
  const last = data.bins.length - 1
  const describe = (index: number) => {
    const { low, high, count } = data.bins[index]
    const interval =
      low === high
        ? label(low)
        : `[${label(low)}, ${label(high)}${index === last ? "]" : ")"}`
    return t("autodesign.population.frequency", { interval, count })
  }
  const inspecting = active !== undefined && !!data.bins[active]
  return (
    <figure className="dp-histogram" data-testid="population-histogram">
      <figcaption aria-live="polite">
        {inspecting ? describe(active) : t("autodesign.population.histogram")}
      </figcaption>
      <div className="dp-plot">
        {data.bins.map((bin, index) => (
          <button
            key={index}
            type="button"
            aria-label={describe(index)}
            onMouseEnter={() => setActive(index)}
            onFocus={() => setActive(index)}
            onClick={() => setActive(index)}
            onBlur={() => setActive(undefined)}
            onMouseLeave={() => setActive(undefined)}
            data-active={active === index || undefined}
          >
            <span style={{ height: `${(bin.count / peak) * 100}%` }}>
              {bin.count > 0 && <b aria-hidden="true">{bin.count}</b>}
            </span>
          </button>
        ))}
      </div>
      <Interval row={data} domain={data} />
      <div className="dp-endpoints">
        {data.min === data.max ? (
          <span>{label(data.min)}</span>
        ) : (
          <>
            <span>{label(data.min)}</span>
            <span>{label(data.max)}</span>
          </>
        )}
      </div>
    </figure>
  )
}

function Groups({
  data,
  view,
  snapshot,
}: {
  data: PopulationDistribution
  view: "islands" | "generations"
  snapshot: boolean
}) {
  const { t } = useTranslation()
  const label = labelFor(data)
  const name = view === "islands" ? "island" : snapshot ? "born" : "generation"
  return (
    <div className="dp-groups" data-testid="population-groups">
      <table>
        <thead>
          <tr>
            <th>{t(`autodesign.population.${name}`)}</th>
            <th>{t("autodesign.population.valid")}</th>
            <th>{t("autodesign.population.spread")}</th>
            <th>{t("autodesign.population.median")}</th>
          </tr>
        </thead>
        <tbody>
          {data[view].map((row) => (
            <tr key={row.id}>
              <th scope="row">{row.id}</th>
              <td>
                {row.count} / {row.total}
              </td>
              <td>
                <Interval row={row} domain={data} />
                <span className="sr-only">
                  {[row.min, row.q1, row.median, row.q3, row.max]
                    .map((v) => label(v))
                    .join(", ")}
                </span>
              </td>
              <td>{label(row.median)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Population controls follow the trend until the reader selects another metric. */
export default function DesignPopulation({
  results,
  metric,
  pending,
  unavailable,
}: Props) {
  const { t } = useTranslation()
  const [selection, setSelection] = useState<{ trend: Metric; value: Metric }>()
  const [choice, setChoice] = useState<View>("distribution")
  const population = results.population
  const requested = selection?.trend === metric ? selection.value : metric
  const options = population?.metrics ?? []
  const data =
    options.find((v) => v.metric === requested) ??
    options.find((v) => v.count > 0) ??
    options[0]
  if (!data || !population)
    return (
      <p role="status" className="da-muted">
        {t(
          pending
            ? "autodesign.resultsStudio.loading"
            : unavailable
              ? "autodesign.scripts.unavailable"
              : "autodesign.population.empty",
        )}
      </p>
    )

  const views: View[] = ["distribution"]
  if (data.islands.length) views.push("islands")
  if (data.generations.length) views.push("generations")
  const view = views.includes(choice) ? choice : "distribution"
  const label = labelFor(data)
  const shown = metricCaption(data.metric, t)
  const suffix = unit(results, data.metric)
  return (
    <section className="dp-panel" data-testid="design-population">
      <div className="dp-tools">
        {options.length > 1 ? (
          <MetricPicker
            results={results}
            metrics={options.map((v) => v.metric)}
            metric={data.metric}
            onChange={(value) => setSelection({ trend: metric, value })}
            label={t("autodesign.population.metric")}
          />
        ) : (
          <strong>
            {shown} {suffix && `(${suffix})`}
          </strong>
        )}
        <span className="dp-coverage">
          {t("autodesign.population.samples", {
            valid: data.count,
            total: data.total,
          })}
          {data.failed > 0 && (
            <span className="da-warning">
              {t("autodesign.population.failed", { count: data.failed })}
            </span>
          )}
          {data.missing > 0 && (
            <span>
              {t("autodesign.population.missing", { count: data.missing })}
            </span>
          )}
        </span>
      </div>
      {population.partial && (
        <p className="da-warning">{t("autodesign.population.partial")}</p>
      )}
      {!data.count ? (
        <p className="da-note">{t("autodesign.population.noValues")}</p>
      ) : (
        <>
          {views.length > 1 && (
            <div className="dp-modes">
              {views.map((key) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={view === key}
                  onClick={() => setChoice(key)}
                >
                  {t(`autodesign.population.${key}`)}
                </button>
              ))}
            </div>
          )}
          <div className="dp-content">
            {view === "distribution" ? (
              <Histogram key={JSON.stringify(data.metric)} data={data} />
            ) : (
              <Groups
                view={view}
                data={data}
                snapshot={population.source === "checkpoint"}
              />
            )}
            <dl className="dp-summary">
              {(["median", "mean", "std", "quartiles"] as const).map((key) => (
                <div key={key}>
                  <dt>{t(`autodesign.population.${key}`)}</dt>
                  <dd>
                    {key === "quartiles"
                      ? `${label(data.q1)} – ${label(data.q3)}`
                      : label(data[key])}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}
    </section>
  )
}
