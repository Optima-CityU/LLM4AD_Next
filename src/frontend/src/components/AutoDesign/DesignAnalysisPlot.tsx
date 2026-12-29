import type { TFunction } from "i18next"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import type { DesignCandidate, DesignResults } from "@/lib/autoDesignStudio"
import {
  direction,
  finite,
  formatValue,
  generationPoints,
  type Measurement,
  type Metric,
  paretoPoints,
  unit,
} from "./DesignAnalysisModel"

function scale(values: number[]) {
  const low = Math.min(...values)
  const high = Math.max(...values)
  const factor = finite(high - low) ? 1 : 2
  const position = (value: number) =>
    low === high
      ? 50
      : 100 * ((value / factor - low / factor) / (high / factor - low / factor))
  // For very close observations, rounded endpoints can look identical.
  const label =
    low !== high && formatValue(low) === formatValue(high)
      ? String
      : formatValue
  return { low, high, position, label }
}

export function metricCaption(key: Metric, t: TFunction) {
  const fitness = t("autodesign.resultsStudio.fitness")
  if (key === null) return fitness
  if (key.toLowerCase() === "fitness" || key === fitness)
    return t("autodesign.resultsStudio.rawMetric", { metric: key })
  return key
}

function metricName(results: DesignResults, key: Metric, t: TFunction) {
  const suffix = unit(results, key)
  return `${metricCaption(key, t)}${suffix ? ` (${suffix})` : ""}`
}

export function MetricPicker({
  results,
  metrics,
  metric,
  onChange,
  horizontal = false,
  label,
}: {
  results: DesignResults
  metrics: Metric[]
  metric: Metric
  onChange: (value: Metric) => void
  horizontal?: boolean
  label?: string
}) {
  const { t } = useTranslation()
  const fitness = t("autodesign.resultsStudio.fitness")
  return (
    <select
      className="da-select"
      value={metrics.indexOf(metric)}
      aria-label={
        label ??
        t(
          horizontal
            ? "autodesign.resultsStudio.axis"
            : "autodesign.resultsStudio.metric",
        )
      }
      onChange={(event) => onChange(metrics[Number(event.target.value)])}
    >
      <optgroup label={t("autodesign.resultsStudio.raw")}>
        {metrics.map(
          (key, i) =>
            key !== null && (
              <option key={key} value={i}>
                {metricName(results, key, t)}
              </option>
            ),
        )}
      </optgroup>
      {metrics.includes(null) && (
        <option value={metrics.indexOf(null)}>{fitness}</option>
      )}
    </select>
  )
}

type PlotProps = {
  results: DesignResults
  metric: Metric
  horizontal: Metric
  pareto: boolean
  selected?: string
  onPick: (row: DesignCandidate) => void
}
export default function DesignAnalysisPlot({
  results,
  metric,
  horizontal,
  pareto,
  selected,
  onPick,
}: PlotProps) {
  const { t } = useTranslation()
  const gradient = useId()
  const [height, setHeight] = useState(208)
  const drag = useRef(0)
  const min = 146
  const max = 460
  const resize = (value: number) =>
    setHeight(Math.max(min, Math.min(max, Math.round(value))))
  const [inspecting, setInspecting] = useState<string>()
  const points = pareto
    ? paretoPoints(results, horizontal, metric)
    : generationPoints(results, metric)
  if (!points.length)
    return (
      <p className="da-note">
        {t(
          pareto
            ? "autodesign.resultsStudio.noPairs"
            : "autodesign.resultsStudio.noTrend",
        )}
      </p>
    )
  const line = !pareto && direction(results, metric) !== "unknown"
  const baseline =
    metric !== null && !pareto ? results.baseline?.[metric] : undefined
  const values = points.map((p) => p.y)
  if (finite(baseline)) values.push(baseline)
  const lowest = Math.min(...values)
  const highest = Math.max(...values)
  const padding = (highest - lowest) * 0.09
  const y = scale(
    finite(lowest - padding) && finite(highest + padding)
      ? [lowest - padding, highest + padding]
      : values,
  )
  const x = scale(points.map((p) => p.x))
  const mid = y.high / 2 + y.low / 2
  const ys =
    lowest === highest
      ? [lowest]
      : new Set([lowest, mid, highest].map(formatValue)).size !== 3
        ? [highest, lowest]
        : [highest, highest / 2 + mid / 2, mid, mid / 2 + lowest / 2, lowest]
  // Keep axis labels evenly spaced even with sparse or unsorted observations.
  const step = Math.max(1, Math.ceil((x.high - x.low) / 6))
  const ticks = [x.low]
  if (pareto) {
    const center = x.low / 2 + x.high / 2
    if (new Set([x.low, center, x.high].map(x.label)).size === 3)
      ticks.push(center)
  } else {
    for (let i = 1; i <= 6; i++) {
      const tick = x.low + i * step
      if (tick >= x.high || x.position(tick) >= 90) break
      ticks.push(tick)
    }
  }
  const xs = Array.from(new Set([...ticks, x.high]))
  const xLabel = pareto
    ? metricName(results, horizontal, t)
    : t("autodesign.resultsStudio.generation")
  const yLabel = metricName(results, metric, t)
  const describe = ({ x, y, candidate }: Measurement) =>
    `${candidate.name || candidate.id} · ${xLabel} ${formatValue(x)} · ${yLabel} ${formatValue(y)}`
  const label = pareto
    ? t("autodesign.resultsStudio.pareto")
    : t(
        line
          ? "autodesign.resultsStudio.perGeneration"
          : "autodesign.resultsStudio.scatter",
      )
  const focusPoint = points.find((p) => p.candidate.id === selected)
  const active = points.find((p) => p.candidate.id === inspecting)
  const coordinates = points
    .map((p) => `${x.position(p.x)},${100 - y.position(p.y)}`)
    .join(" ")
  return (
    <figure className="da-figure" aria-label={label} style={{ height }}>
      <div className="da-chart">
        <div
          className="da-y-axis"
          style={{
            width: `${Math.max(...ys.map((v) => y.label(v).length)) + 1}ch`,
          }}
        >
          {ys.map((v) => (
            <span key={v} style={{ bottom: `${y.position(v)}%` }}>
              {y.label(v)}
            </span>
          ))}
        </div>
        <div className="da-plot" data-testid="design-plot">
          {ys.map((v) => (
            <i key={v} style={{ bottom: `${y.position(v)}%` }} />
          ))}
          {xs.map((v, i) => (
            <span
              className="da-x-tick"
              title={String(v)}
              data-align={
                x.label(v).length > 5 && xs.length > 1
                  ? v === x.high
                    ? "end"
                    : v === x.low
                      ? "start"
                      : undefined
                  : undefined
              }
              data-intermediate={
                (xs.length > 4 && i % 2 === 1 && i !== xs.length - 1) ||
                undefined
              }
              key={v}
              style={{ left: `${x.position(v)}%` }}
            >
              {x.label(v)}
            </span>
          ))}
          {finite(baseline) && (
            <i
              className="da-baseline"
              title={t("autodesign.resultsStudio.baseline")}
              style={{ bottom: `${y.position(baseline)}%` }}
            >
              <span>
                {t("autodesign.resultsStudio.baseline")} {formatValue(baseline)}{" "}
                {unit(results, metric)}
              </span>
            </i>
          )}
          {line && points.length > 1 && (
            <svg
              aria-hidden="true"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                  <stop
                    offset="0%"
                    stopColor="currentColor"
                    stopOpacity=".17"
                  />
                  <stop
                    offset="100%"
                    stopColor="currentColor"
                    stopOpacity=".015"
                  />
                </linearGradient>
              </defs>
              <polygon
                points={`0,100 ${coordinates} 100,100`}
                fill={`url(#${gradient})`}
              />
              <polyline
                points={coordinates}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}
          {focusPoint && (
            <span
              className="da-guide"
              style={{
                left: `${x.position(focusPoint.x)}%`,
                height: `${100 - y.position(focusPoint.y)}%`,
              }}
            />
          )}
          {points.map((point, index) => (
            <button
              type="button"
              className="da-point"
              key={point.candidate.id}
              data-design-point={point.candidate.id}
              style={{
                left: `${x.position(point.x)}%`,
                bottom: `${y.position(point.y)}%`,
              }}
              aria-label={describe(point)}
              aria-pressed={point.candidate.id === selected}
              tabIndex={point === (focusPoint ?? points[0]) ? 0 : -1}
              onFocus={() => setInspecting(point.candidate.id)}
              onBlur={() => setInspecting(undefined)}
              onPointerEnter={() => setInspecting(point.candidate.id)}
              onPointerLeave={() => setInspecting(undefined)}
              onKeyDown={(event) => {
                const step =
                  event.key === "ArrowRight"
                    ? 1
                    : event.key === "ArrowLeft"
                      ? -1
                      : 0
                if (!step) return
                event.preventDefault()
                const buttons =
                  event.currentTarget.parentElement?.querySelectorAll("button")
                buttons?.[
                  (index + step + points.length) % points.length
                ].focus()
              }}
              onClick={() => onPick(point.candidate)}
            />
          ))}
        </div>
      </div>
      <figcaption className="sr-only">
        {label} · {xLabel}
      </figcaption>
      <hr
        className="da-resize"
        tabIndex={0}
        aria-label={t("autodesign.resultsStudio.resize")}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={height}
        onKeyDown={(event) => {
          switch (event.key) {
            case "Home":
              resize(min)
              break
            case "End":
              resize(max)
              break
            case "ArrowUp":
              resize(height - 16)
              break
            case "ArrowDown":
              resize(height + 16)
              break
            default:
              return
          }
          event.preventDefault()
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = height - event.clientY
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            resize(drag.current + event.clientY)
        }}
      />
      {active && <output className="da-hover">{describe(active)}</output>}
    </figure>
  )
}
