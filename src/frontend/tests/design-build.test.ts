import assert from "node:assert/strict"
import test from "node:test"
import {
  buildProgress,
  buildState,
  groupFiles,
  moduleFailure,
  moduleKind,
  moduleLayout,
  modulePresentation,
  projectFile,
  projectRoot,
  readChecks,
  readSamples,
  relativeProjectPath,
} from "../src/components/AutoDesign/DesignBuildModel.ts"
import type { DesignModule } from "../src/lib/autoDesignStudio.ts"

const root = "old/examples"
const projectPath = `/workspace/source/draft/${root}`
const files = [
  "src/run.py",
  "evaluator.py",
  "data/model.csv",
  "config.yaml",
  "tests/test_score.py",
  "README.md",
  "license.datx",
].map((path) => ({ path: `${root}/${path}` }))
const props = {
  files,
  report: { status: "passed", project_path: projectPath },
  context: { selected_project_path: projectPath, validation_current: true },
  ready: true,
  dirty: false,
}

test("validation requires a clean matching verified project even when other props lag behind", () => {
  assert.equal(buildState(props), "ready")
  assert.equal(buildState({ ...props, dirty: true }), "dirty")
  assert.equal(buildState({ ...props, ready: false }), "stale")
  assert.equal(buildState({ ...props, files: [] }), "stale")
  assert.equal(
    buildState({ ...props, context: { validation_current: false } }),
    "stale",
  )
  assert.equal(
    buildState({ ...props, context: { draft_conflicts: ["config"] } }),
    "conflict",
  )
  assert.equal(
    buildState({
      ...props,
      report: { ...props.report, source_task_id: "sibling" },
    }),
    "stale",
  )
  assert.equal(
    buildState({
      ...props,
      report: { ...props.report, project_path: `${projectPath}-old` },
    }),
    "stale",
  )
  assert.equal(
    buildState({
      ...props,
      report: { ...props.report, checks: [{ id: "config", status: "failed" }] },
    }),
    "failed",
  )
  assert.equal(
    buildState({ ...props, report: { status: "running" } }),
    "running",
  )
  assert.equal(buildState({ ...props, report: {} }), "draft")
  assert.equal(buildState({ ...props, report: {}, files: [] }), "empty")
})

test("validation exposes only actual checks, finite sample measurements and no fabricated scores", () => {
  const report = {
    checks: [
      null,
      [],
      {},
      { id: "sources", status: "unknown" },
      { id: "evaluation", status: "failed", error: "No candidates" },
    ],
    samples: [
      1,
      { path: "ignored", score: "unavailable" },
      {
        path: "data/a",
        score: 0,
        metrics: { bad: NaN, error: "1", duration: 0.15 },
      },
      { path: "b", metrics: { cost: -1 }, score: Infinity },
    ],
  }
  assert.deepEqual(readChecks({}), [])
  assert.deepEqual(readChecks(report), [
    { id: "sources", state: "unknown", error: "" },
    { id: "evaluation", state: "failed", error: "No candidates" },
  ])
  assert.deepEqual(readSamples(report), [
    { path: "data/a", score: 0, metrics: [["duration", 0.15]] },
    { path: "b", score: null, metrics: [["cost", -1]] },
  ])
  assert.deepEqual(readSamples({ samples: [null, [], {}] }), [])
})

test("grouping preserves the selected root and each original file once", () => {
  const items = [...files.slice(0, -1), { path: `${root}/misc.datx` }]
  assert.equal(projectRoot(`${projectPath}/`), root)
  assert.equal(
    relativeProjectPath("old/examples-2/main.py", root),
    "old/examples-2/main.py",
  )
  const groups = groupFiles(items, root)
  assert.deepEqual(
    groups.map((group) => group.id),
    ["algorithm", "evaluation", "data", "config", "tests", "docs", "other"],
  )
  assert.deepEqual(
    groups.flatMap((group) => group.items),
    items,
  )
})

test("links do not fall back to another file with the same basename", () => {
  assert.equal(projectFile("src/run.py", files, root), files[0])
  assert.equal(projectFile(files[0].path, files, root), files[0])
  assert.equal(projectFile("elsewhere/run.py", files, root), undefined)
  assert.equal(projectFile("../src/run.py", files, root), undefined)
  assert.equal(projectFile("run.py", files, root), undefined)
  const other = { path: "src/run.py" }
  assert.equal(projectFile("src/run.py", [other, ...files], root), files[0])
  assert.equal(projectFile("src/run.py", [other], root), undefined)
  assert.equal(projectFile("draft/src/run.py", [other], ""), undefined)
})

const node = (id: string, depends_on: string[] = []): DesignModule => ({
  id,
  title: id,
  paths: [],
  description: id,
  depends_on,
})
test("graph layout preserves real edges with shuffled input and shared prerequisites", () => {
  const graph = [
    node("score", ["left", "right"]),
    node("left", ["read"]),
    node("read"),
    node("right", ["read"]),
  ]
  const [read, left, right, score] = moduleLayout(graph)
  assert.equal(read.item.id, "read")
  assert.ok(
    read.position.y < left.position.y && left.position.y < score.position.y,
  )
  assert.equal(left.position.y, right.position.y)
  assert.notEqual(left.position.x, right.position.x)
  assert.deepEqual(score.dependencies, ["left", "right"])
  assert.deepEqual(moduleLayout([]), [])
})
test("cyclic dependencies remain inspectable without inventing nodes", () => {
  const graph = [node("a", ["b"]), node("b", ["a"]), node("c", ["missing"])]
  const layout = moduleLayout(graph)
  assert.equal(layout.length, 3)
  assert.deepEqual(layout.find((row) => row.item.id === "a")?.dependencies, [
    "b",
  ])
  assert.deepEqual(layout.find((row) => row.item.id === "c")?.dependencies, [])
})

test("module roles use published paths, with a neutral fallback", () => {
  for (const [index, role] of [
    "algorithm",
    "evaluation",
    "data",
    "config",
    "tests",
    "docs",
    "docs",
  ].entries()) {
    const item = { ...node("n"), paths: [files[index].path] }
    assert.equal(moduleKind(item, root), role)
  }
  assert.equal(
    moduleKind({ ...node("unknown"), paths: ["misc.datx"] }, root),
    "module",
  )
  assert.equal(
    moduleKind({ ...node("evaluator"), title: "Data" }, root),
    "module",
  )
})
test("failure locations match explicit diagnostics and a single owner in the current project", () => {
  const run = { ...node("run"), paths: [files[0].path] }
  const cost = { ...node("cost"), paths: [files[1].path] }
  const graph = [run, cost]
  const locate = (message: string) =>
    moduleFailure({ error: message }, graph, files, root)
  for (const message of [
    "evaluator.py:3: unexpected token",
    'File "/workspace/source/draft/old/examples/evaluator.py", line 3, in check',
    'File "old/examples/evaluator.py", line 3',
    "./evaluator.py:3:12",
  ]) {
    assert.deepEqual(locate(message), {
      id: "cost",
      line: 3,
      path: files[1].path,
      message,
    })
  }
  for (const message of [
    "Missing input",
    "other/evaluator.py:1",
    "/workspace/source/draft/another/evaluator.py:2",
    "../evaluator.py:4",
    "run.py:4",
    "evaluator.py:0",
  ])
    assert.equal(locate(message), undefined)
  assert.equal(
    moduleFailure(
      {
        checks: [{ id: "evaluation", status: "passed", error: "src/run.py:3" }],
      },
      graph,
      files,
      root,
    ),
    undefined,
  )
  assert.equal(
    moduleFailure(
      { error: "src/run.py:3" },
      [...graph, { ...run, id: "shared" }],
      files,
      root,
    ),
    undefined,
  )
})

test("unclassified nodes follow links, regardless of translated or misleading titles", () => {
  const graph = [
    { ...node("orders"), title: "Output", paths: ["orders.txt"] },
    { ...node("seed", ["orders"]), title: "Evaluator" },
    { ...node("search", ["orders"]), paths: ["search.txt"] },
    { ...node("cost", ["seed", "search"]), title: "Input", paths: ["cost.py"] },
  ]
  const results = graph.map((item) => modulePresentation(item, graph, ""))
  assert.deepEqual(
    results.map((item) => item.role),
    ["source", "processing", "processing", "output"],
  )
  assert.deepEqual(
    results.map((item) => item.caption),
    [
      "topology.source",
      "topology.single",
      "topology.single",
      "topology.output",
    ],
  )
  const merged = node("merge", ["orders", "seed", "seed"])
  const withNext = [...graph, merged, node("write", ["merge"])]
  assert.equal(modulePresentation(merged, withNext, "").count, 2)
  assert.equal(
    modulePresentation(merged, withNext, "").caption,
    "topology.many",
  )
  assert.equal(
    modulePresentation({ ...merged, paths: ["data/stops.csv"] }, withNext, "")
      .caption,
    "groups.data",
  )
  assert.equal(
    modulePresentation({ ...merged, paths: ["evaluate.py"] }, withNext, "")
      .caption,
    "groups.evaluation",
  )
})

test("progress tracks published work and the current version, including older projects with no brief", () => {
  const blank = { ...props, artifacts: {}, report: {}, files: [], ready: false }
  const start = buildProgress(blank)
  assert.equal(start.stage, "goal")
  assert.deepEqual(start.defaults, {
    brief: true,
    materials: true,
    structure: true,
    validation: true,
    config: true,
  })
  const plan = buildProgress({
    ...blank,
    artifacts: { design_brief: { objective: "Travel time" } },
  })
  assert.equal(plan.stage, "solution")
  assert.equal(plan.complete.goal, true)
  assert.deepEqual(plan.defaults, start.defaults)
  const legacy = buildProgress({ ...blank, files })
  assert.equal(legacy.stage, "validation")
  assert.equal(legacy.complete.goal, false)
  assert.equal(legacy.complete.solution, true)
  const ready = { ...props, artifacts: { design_graph: [node("checked")] } }
  assert.equal(buildProgress(ready).stage, "setup")
  assert.deepEqual(buildProgress(ready).defaults, {
    ...start.defaults,
    materials: false,
  })
  for (const outdated of [
    { ...ready, dirty: true },
    { ...ready, ready: false },
    { ...ready, context: { draft_conflicts: ["file:src/run.py"] } },
    { ...ready, report: { ...ready.report, source_task_id: "sibling" } },
  ]) {
    assert.equal(buildProgress(outdated).stage, "validation")
    assert.equal(buildProgress(outdated).complete.validation, false)
  }
})

test("child changes lead to solution until validation runs, with materials initially folded even without a graph", () => {
  const task = {
    id: "child",
    parent_id: "parent",
    project_id: "route",
    name: "Revised routes",
    description: null,
    status: "uninitialized" as const,
    input_args: {},
    created_time: "2026-01-01T00:00:00Z",
    updated_time: "2026-01-01T00:00:00Z",
  }
  const changes = [{ id: "swap", title: "Swap", detail: "Swap adjacent stops" }]
  const child = {
    ...props,
    context: { ...props.context, task },
    artifacts: { selected_changes: changes },
  }
  for (const report of [{}, { status: "passed", source_task_id: "parent" }]) {
    const draft = buildProgress({ ...child, report })
    assert.equal(draft.stage, "solution")
    assert.equal(draft.primaryHandoff, true)
    assert.equal(draft.complete.solution, false)
    assert.equal(draft.defaults.materials, false)
    assert.equal(draft.defaults.structure, true)
    assert.deepEqual(draft.pending, changes)
  }
  for (const status of ["running", "failed"]) {
    const checking = buildProgress({ ...child, report: { status } })
    assert.equal(checking.stage, "validation")
    assert.equal(checking.defaults.validation, true)
    assert.equal(checking.primaryHandoff, false)
  }
  assert.equal(buildProgress(child).stage, "setup")
})
