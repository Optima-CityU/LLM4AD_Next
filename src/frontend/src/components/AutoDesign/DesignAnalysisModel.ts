import type { DesignCandidate, DesignResults } from "@/lib/autoDesignStudio"

// null selects optimizer fitness. Even a raw metric named "fitness" stays distinct.
export type Metric = string | null
export type Measurement = { candidate: DesignCandidate; x: number; y: number }

export function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

export function rawMetrics(results: DesignResults) {
  const keys = new Set<string>()
  for (const candidate of results.candidates) {
    for (const [name, value] of Object.entries(candidate.metrics)) {
      if (finite(value)) keys.add(name)
    }
  }
  return Array.from(keys)
}

export function winner(results: DesignResults) {
  return results.candidates.find(
    (row) => row.id === results.best_id && !row.error,
  )
}

export function measured(row: DesignCandidate | undefined, metric: Metric) {
  if (!row || row.error) return
  const value = metric === null ? row.score : row.metrics[metric]
  return finite(value) ? value : undefined
}

export function direction(results: DesignResults, metric: Metric) {
  if (metric === null) return "max"
  const value = results.directions?.[metric]
  return value === "min" || value === "max" ? value : "unknown"
}

export function unit(results: DesignResults, metric: Metric) {
  if (metric === null) return ""
  const label = results.units?.[metric]
  return typeof label === "string" ? label.trim() : ""
}

export function compareWinners(
  current: DesignResults,
  reference: DesignResults,
  metric: Metric,
) {
  if (!current.basis?.trim() || current.basis !== reference.basis) {
    return { error: "incompatible" } as const
  }
  const value = measured(winner(current), metric)
  const other = measured(winner(reference), metric)
  const mode = direction(current, metric)
  if (
    value === undefined ||
    other === undefined ||
    mode === "unknown" ||
    mode !== direction(reference, metric) ||
    unit(current, metric) !== unit(reference, metric)
  ) {
    return { error: "incompatibleMetric" } as const
  }
  return { value, other, difference: value - other }
}

export function generationPoints(results: DesignResults, metric: Metric) {
  const mode = direction(results, metric)
  const byGeneration = new Map<number, Measurement>()
  const scatter: Measurement[] = []
  for (const candidate of results.candidates) {
    const x = candidate.generation
    const y = measured(candidate, metric)
    if (!finite(x) || y === undefined) continue
    const point = { candidate, x, y }
    if (mode === "unknown") {
      scatter.push(point)
      continue
    }
    const previous = byGeneration.get(x)
    if (!previous || (mode === "min" ? y < previous.y : y > previous.y)) {
      byGeneration.set(x, point)
    }
  }
  const points =
    mode === "unknown" ? scatter : Array.from(byGeneration.values())
  return points.sort((a, b) => a.x - b.x)
}

export function paretoPoints(
  results: DesignResults,
  horizontal: Metric,
  vertical: Metric,
) {
  const points: Measurement[] = []
  if (horizontal === vertical) return points
  for (const candidate of results.candidates) {
    if (!candidate.pareto) continue
    const x = measured(candidate, horizontal)
    const y = measured(candidate, vertical)
    if (x !== undefined && y !== undefined) points.push({ candidate, x, y })
  }
  return points
}

export function formatValue(value?: number | null) {
  if (!finite(value)) return "—"
  const rounded = Number(value.toPrecision(6))
  return String(finite(rounded) ? rounded : value)
}

// A reported baseline belongs to a raw metric. Fitness has no implied baseline.
export function baselineChange(results: DesignResults, metric: Metric) {
  if (
    metric === null ||
    !results.basis?.trim() ||
    direction(results, metric) === "unknown"
  )
    return
  const start = results.baseline?.[metric]
  const value = measured(winner(results), metric)
  if (!finite(start) || start <= 0 || !finite(value)) return
  const change = ((value - start) / start) * 100
  return finite(change) ? change : undefined
}

export function analysisAxes(
  results: DesignResults,
  chosen?: Metric,
  other?: Metric,
) {
  const raw = rawMetrics(results)
  const front = results.candidates.filter((row) => row.pareto && !row.error)
  const pareto = front.length > 0
  const best = winner(results)
  const options: Metric[] = [...raw, null]
  const first = pareto
    ? (front.find(
        (row) => Object.values(row.metrics).filter(finite).length >= 2,
      ) ??
      front.find(
        (row) => finite(row.score) && Object.values(row.metrics).some(finite),
      ) ??
      front[0])
    : best
  const metric =
    chosen !== undefined && options.includes(chosen)
      ? chosen
      : first
        ? (raw.find((key) => measured(first, key) !== undefined) ?? null)
        : (raw[0] ?? null)
  const horizontalOptions = options.filter((key) => key !== metric)
  const paired = horizontalOptions.find((key) =>
    front.some(
      (row) => finite(measured(row, key)) && finite(measured(row, metric)),
    ),
  )
  // A null match is a measured fitness pair, not a missing horizontal axis.
  const horizontal =
    other !== undefined && horizontalOptions.includes(other)
      ? other
      : paired !== undefined
        ? paired
        : (horizontalOptions[0] ?? null)
  return { metric, options, horizontal, horizontalOptions, front, pareto }
}
