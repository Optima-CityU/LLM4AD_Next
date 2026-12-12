import type { AutoDesignFile } from "@/client"
import type { DesignBuildProps, DesignModule } from "@/lib/autoDesignStudio"

export const buildKey = "autodesign.buildStudio"

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (item) => item && typeof item === "object" && !Array.isArray(item),
      )
    : []
}

const checkStates = ["passed", "failed", "running", "pending"] as const

export function readChecks(report: DesignBuildProps["report"]) {
  return records(report.checks).flatMap((check) => {
    if (typeof check.id !== "string" || !check.id.trim()) return []
    return [
      {
        id: check.id,
        state: checkStates.find((state) => state === check.status) ?? "unknown",
        error: typeof check.error === "string" ? check.error : "",
      },
    ]
  })
}

export function readSamples(report: DesignBuildProps["report"]) {
  return records(report.samples).flatMap((sample) => {
    const score =
      typeof sample.score === "number" && Number.isFinite(sample.score)
        ? sample.score
        : null
    const metrics =
      sample.metrics &&
      typeof sample.metrics === "object" &&
      !Array.isArray(sample.metrics)
        ? Object.entries(sample.metrics).filter(
            (entry): entry is [string, number] => Number.isFinite(entry[1]),
          )
        : []
    if (score === null && !metrics.length) return []
    return [
      {
        path: typeof sample.path === "string" ? sample.path : "",
        score,
        metrics,
      },
    ]
  })
}

export function buildState({
  context,
  report,
  ready,
  files,
  dirty,
}: Pick<DesignBuildProps, "context" | "ready" | "report" | "files" | "dirty">) {
  if (dirty) return "dirty"
  if (context.draft_conflicts?.length) return "conflict"
  // A session may also contain verification evidence for a sibling version.
  const expected =
    context.selected_project_path ?? (context.task ? context.draft_path : null)
  if (
    (report.source_task_id && report.source_task_id !== context.task?.id) ||
    (expected &&
      typeof report.project_path === "string" &&
      projectRoot(report.project_path) !== projectRoot(expected))
  )
    return "stale"
  if (report.status === "running") return "running"
  if (
    report.status === "failed" ||
    readChecks(report).some((check) => check.state === "failed")
  )
    return "failed"
  if (report.status === "passed")
    return ready && files.length && context.validation_current !== false
      ? "ready"
      : "stale"
  return files.length ? "draft" : "empty"
}

export function projectRoot(path?: string | null) {
  return (
    path
      ?.replace(/^\/workspace\/source\/draft(?:\/|$)/, "")
      .replace(/\/$/, "") ?? ""
  )
}

export function relativeProjectPath(path: string, root: string) {
  return root && path.startsWith(`${root}/`)
    ? path.slice(root.length + 1)
    : path
}

/** Resolve a report or handoff path without crossing into another project. */
export function projectFile(
  path: string,
  files: AutoDesignFile[],
  root: string,
) {
  const name = path.replace(/^\.\//, "")
  if (name.split("/").some((part) => !part || part === "." || part === ".."))
    return
  const scoped = root ? `${root}/${name}` : name
  return (
    files.find((file) => file.path === scoped) ??
    (root && name.startsWith(`${root}/`)
      ? files.find((file) => file.path === name)
      : undefined)
  )
}

const categories = [
  "algorithm",
  "evaluation",
  "data",
  "config",
  "tests",
  "docs",
  "other",
] as const
type Category = (typeof categories)[number]

function categoryOf(path: string): Category {
  const name = path.toLowerCase()
  if (/(^|\/)(tests?\/|test[_-])|[_-]test\.|\.(test|spec)\./.test(name))
    return "tests"
  if (/(^|\/)(docs?\/|readme\b|license\b)|\.(md|markdown|rst|tex)$/.test(name))
    return "docs"
  if (
    /(^|\/)(data(sets?)?|instances?|benchmarks?|samples?)\/|\.(csv|tsv|parquet|npy|npz|jsonl)$/.test(
      name,
    )
  )
    return "data"
  if (
    /(^|\/)(evaluat(or|ion|e)|scor(er|ing|e)|fitness|metrics?|validator)(s)?[./_-]/.test(
      name,
    )
  )
    return "evaluation"
  if (
    /(^|\/)(configs?\/|config\.|requirements\b|dockerfile\b|makefile\b|setup\.py|package(-lock)?\.json)|\.(ya?ml|toml|lock|ini)$/.test(
      name,
    )
  )
    return "config"
  if (
    /(^|\/)(src|candidate|algorithm|solution|initial_code)\/|\.(py|c|cpp|cc|h|hpp|cu|jl|java|rs|go|js|ts|m|r)$/.test(
      name,
    )
  )
    return "algorithm"
  return "other"
}

export function groupFiles(files: AutoDesignFile[], root: string) {
  const groups = new Map<Category, AutoDesignFile[]>()
  for (const file of files) {
    const key = categoryOf(relativeProjectPath(file.path, root))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)?.push(file)
  }
  return categories.flatMap((id) => {
    const items = groups.get(id)
    return items ? [{ id, items }] : []
  })
}

export const moduleRowHeight = 96

/** Place prerequisites above their dependents, keeping input order within each rank. */
export function moduleLayout(modules: DesignModule[]) {
  const ids = new Set(modules.map((item) => item.id))
  const remaining = new Set(ids)
  const layers: DesignModule[][] = []
  while (remaining.size) {
    const next = modules.filter(
      (item) =>
        remaining.has(item.id) &&
        !item.depends_on.some((id) => remaining.has(id)),
    )
    // Cyclic legacy graphs still have inspectable modules and their original edges.
    if (!next.length) {
      layers.push(modules.filter((item) => remaining.has(item.id)))
      break
    }
    layers.push(next)
    for (const item of next) remaining.delete(item.id)
  }
  return layers.flatMap((layer, row) =>
    layer.map((item, index) => ({
      item,
      position: {
        x: (index - (layer.length - 1) / 2) * 252,
        y: row * moduleRowHeight,
      },
      dependencies: [...new Set(item.depends_on)].filter((id) => ids.has(id)),
    })),
  )
}

export function moduleKind(item: DesignModule, root: string) {
  const kind = item.paths
    .map((path) => categoryOf(relativeProjectPath(path, root)))
    .find((kind) => kind !== "other")
  return kind ?? "module"
}

/** File evidence takes priority. Infer only the node's position from declared links. */
export function modulePresentation(
  item: DesignModule,
  modules: DesignModule[],
  root: string,
) {
  const kind = moduleKind(item, root)
  const count = new Set(item.depends_on).size
  const role =
    kind === "data"
      ? "source"
      : kind === "evaluation"
        ? "output"
        : !count
          ? "source"
          : modules.some((other) => other.depends_on.includes(item.id))
            ? "processing"
            : "output"
  const caption =
    kind !== "module" && kind !== "algorithm"
      ? `groups.${kind}`
      : role === "processing"
        ? `topology.${count === 1 ? "single" : "many"}`
        : `topology.${role}`
  return { kind, count, role, caption, linked: item.paths.length > 0 } as const
}

// Only link failures naming an actual, unique draft path. A failed evaluation
// check by itself says nothing about which module caused the failure.
export function moduleFailure(
  report: DesignBuildProps["report"],
  modules: DesignModule[],
  files: AutoDesignFile[],
  root: string,
) {
  const errors = readChecks(report)
    .filter((check) => check.state === "failed")
    .map((check) => check.error)
  if (typeof report.error === "string") errors.push(report.error)
  for (const message of errors) {
    const matches = message.matchAll(
      /(?:^|[\s("'`=])(?:\.\/|\/workspace\/source\/draft\/)?([^"'`\s:,()]+)(?:["']?,\s*line\s+|:)([1-9]\d*)\b/g,
    )
    for (const [, path, number] of matches) {
      const file = projectFile(path, files, root)
      if (!file) continue
      const owners = modules.filter((item) => item.paths.includes(file.path))
      if (owners.length === 1)
        return {
          id: owners[0].id,
          path: file.path,
          line: Number(number),
          message,
        }
    }
  }
}

export const steps = ["goal", "solution", "validation", "setup"] as const
export type Step = (typeof steps)[number]
export type FoldId =
  | "brief"
  | "materials"
  | "structure"
  | "validation"
  | "config"
export const stepTarget: Record<Step, FoldId> = {
  goal: "brief",
  solution: "structure",
  validation: "validation",
  setup: "config",
}

export function buildProgress(
  props: Pick<
    DesignBuildProps,
    "artifacts" | "report" | "context" | "dirty" | "ready" | "files"
  >,
) {
  const { artifacts, files, context } = props
  const state = buildState(props)
  const brief = Boolean(artifacts.design_brief?.objective)
  const graph = Boolean(artifacts.design_graph?.length)
  const pending =
    context.task?.parent_id && context.task.status === "uninitialized"
      ? (artifacts.selected_changes ?? [])
      : []
  const primaryHandoff =
    pending.length > 0 &&
    (state === "empty" || state === "draft" || state === "stale")
  const empty =
    !brief && !graph && !files.length && !primaryHandoff && state === "empty"
  const stage: Step =
    state === "ready"
      ? "setup"
      : primaryHandoff
        ? "solution"
        : state !== "empty"
          ? "validation"
          : empty
            ? "goal"
            : "solution"
  const complete: Record<Step, boolean> = {
    goal: brief,
    solution: !!files.length && !primaryHandoff,
    validation: state === "ready",
    setup: false,
  }
  const defaults: Record<FoldId, boolean> = {
    brief: true,
    materials: !graph && !context.task,
    structure: true,
    validation: true,
    config: true,
  }
  return {
    stage,
    state,
    complete,
    empty,
    defaults,
    pending,
    primaryHandoff,
  } as const
}

export function experimentSettings(context: DesignBuildProps["context"]) {
  const evolution = (context.config ?? context.task?.input_args)?.evolution
  if (!evolution || typeof evolution !== "object") return []
  return (["type", "population_size", "max_generations"] as const).flatMap(
    (id) => {
      const value = (evolution as Record<string, unknown>)[id]
      return (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && value.trim())
        ? [{ id, value }]
        : []
    },
  )
}
