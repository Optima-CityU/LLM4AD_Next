import assert from "node:assert/strict"
import { test } from "node:test"
import {
  analysisAxes,
  baselineChange,
  compareWinners,
  direction,
  formatValue,
  generationPoints,
  measured,
  paretoPoints,
  rawMetrics,
  winner,
} from "../src/components/AutoDesign/DesignAnalysisModel.ts"
import type { DesignResults } from "../src/lib/autoDesignStudio.ts"

const run: DesignResults = {
  basis: "evaluation-1",
  directions: { cost: "min", fitness: "min" },
  units: { cost: "s" },
  candidates: [
    {
      id: "a",
      name: "A",
      generation: 2,
      metrics: { cost: 1, fitness: 5 },
      score: -2,
      pareto: true,
    },
    {
      id: "b",
      name: "B",
      generation: 0,
      metrics: { cost: 2, fitness: 4 },
      score: -4,
    },
    {
      id: "c",
      name: "C",
      generation: 2,
      metrics: { cost: 0, fitness: 6 },
      score: -3,
      pareto: true,
    },
    {
      id: "err",
      name: "E",
      generation: 2,
      metrics: { cost: -9 },
      error: "invalid",
      score: 10,
    },
    { id: "unknown", name: "U", metrics: { cost: -10, bad: NaN }, score: -5 },
  ],
  best_id: "a",
  has_best_code: false,
}

test("Raw minimization, zero, sparse generations, negative fitness and an identically named raw field stay distinct", () => {
  assert.deepEqual(rawMetrics(run), ["cost", "fitness"])
  assert.equal(direction(run, null), "max")
  assert.equal(direction(run, "fitness"), "min")
  assert.deepEqual(
    generationPoints(run, "cost").map((p) => [p.x, p.y, p.candidate.id]),
    [
      [0, 2, "b"],
      [2, 0, "c"],
    ],
  )
  assert.deepEqual(
    generationPoints(run, null).map((p) => p.y),
    [-4, -2],
  )
  assert.equal(measured(winner(run), "fitness"), 5)
  assert.equal(winner({ ...run, best_id: null }), undefined)
  assert.equal(winner({ ...run, best_id: "err" }), undefined)
  assert.equal(formatValue(0), "0")
  assert.equal(formatValue(Infinity), "—")
})
test("Unknown direction plots observations without inferring a winner, and only declared Pareto pairs appear", () => {
  assert.deepEqual(
    generationPoints({ ...run, directions: {} }, "cost").map((p) => p.y),
    [2, 1, 0],
  )
  assert.deepEqual(
    paretoPoints(run, "cost", "fitness").map((p) => [p.x, p.y]),
    [
      [1, 5],
      [0, 6],
    ],
  )
  assert.deepEqual(paretoPoints(run, "cost", "cost"), [])
  assert.deepEqual(paretoPoints(run, "cost", "missing"), [])
})
test("Comparison needs identical verified basis and two recorded winners in the same unit and direction", () => {
  for (const basis of [undefined, null, "", "  "]) {
    assert.deepEqual(
      compareWinners({ ...run, basis }, { ...run, basis }, null),
      { error: "incompatible" },
    )
  }
  assert.deepEqual(
    compareWinners(run, { ...run, basis: "different" }, "cost"),
    { error: "incompatible" },
  )
  const cases: Partial<DesignResults>[] = [
    { units: {} },
    { units: { cost: "ms" } },
    { directions: {} },
    { directions: { cost: "max" } },
    { best_id: null },
    { best_id: "err" },
  ]
  for (const changes of cases) {
    assert.deepEqual(compareWinners(run, { ...run, ...changes }, "cost"), {
      error: "incompatibleMetric",
    })
  }
  assert.deepEqual(compareWinners(run, { ...run, best_id: "c" }, "cost"), {
    value: 1,
    other: 0,
    difference: 1,
  })
  assert.deepEqual(compareWinners(run, { ...run, best_id: "c" }, null), {
    value: -2,
    other: -3,
    difference: 1,
  })
})

test("The front requires explicit membership and chooses distinct observed raw axes before fitness", () => {
  const { front, pareto, metric, horizontal } = analysisAxes(run)
  assert.deepEqual(
    front.map((row) => row.id),
    ["a", "c"],
  )
  assert.equal(pareto, true)
  assert.equal(metric, "cost")
  assert.equal(horizontal, "fitness")
  assert.equal(analysisAxes(run, null).metric, null)
  assert.equal(
    analysisAxes({
      ...run,
      candidates: run.candidates.map((row) => ({
        ...row,
        pareto: !!row.error,
      })),
    }).pareto,
    false,
  )
})
test("The change from baseline requires a known direction, positive baseline, recorded winner and verified basis", () => {
  const base = { ...run, baseline: { cost: 2 } }
  assert.equal(baselineChange(base, "cost"), -50)
  for (const missing of [
    { basis: null },
    { directions: {} },
    { best_id: null },
    { baseline: { cost: 0 } },
    { baseline: { cost: -2 } },
  ])
    assert.equal(baselineChange({ ...base, ...missing }, "cost"), undefined)
  assert.equal(baselineChange(base, null), undefined)
})

test("A sparse front can use fitness when the second raw value exists only outside the archive", () => {
  const result: DesignResults = {
    ...run,
    candidates: [
      {
        id: "archive",
        name: "archive",
        metrics: { latency: 9 },
        score: 1,
        pareto: true,
      },
      { id: "extra", name: "extra", metrics: { other: 2 } },
    ],
  }
  const { horizontal, metric } = analysisAxes(result)
  assert.equal(horizontal, null)
  assert.equal(metric, "latency")
  assert.equal(paretoPoints(result, horizontal, metric).length, 1)
})
