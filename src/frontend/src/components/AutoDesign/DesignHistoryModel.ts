import type {
  DesignJournal,
  DesignJournalEvent,
  DesignJournalFile,
  DesignJournalVariant,
  DesignSnapshot,
} from "@/lib/autoDesignStudio"

export const historyKey = "autodesign.historyStudio"

export function historyDate(value: string, language: string) {
  const date = new Date(value)
  return Number.isNaN(date.valueOf())
    ? value
    : date.toLocaleString(language, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
}

export function versionLabel(version: DesignJournalVariant) {
  return [version.tag, version.name, version.id.slice(0, 8)]
    .filter(Boolean)
    .join(" · ")
}

/** Build only declared parent edges. An absent parent is not necessarily the root. */
export function versionLayout(versions: DesignJournalVariant[]) {
  const all = new Map(versions.map((v) => [v.id, v]))
  const children = new Map<string, DesignJournalVariant[]>()
  const roots: DesignJournalVariant[] = []
  for (const v of all.values()) {
    if (!v.parent_id || !all.has(v.parent_id)) {
      roots.push(v)
    } else {
      const list = children.get(v.parent_id) ?? []
      list.push(v)
      children.set(v.parent_id, list)
    }
  }
  const visited = new Set<string>()
  const edges: { source: string; target: string }[] = []
  const nodes: {
    version: DesignJournalVariant
    position: { x: number; y: number }
  }[] = []
  let column = 0
  function visit(v: DesignJournalVariant, depth: number): number {
    visited.add(v.id)
    const positions: number[] = []
    for (const child of children.get(v.id) ?? []) {
      if (visited.has(child.id)) continue
      edges.push({ source: v.id, target: child.id })
      positions.push(visit(child, depth + 1))
    }
    const x = positions.length
      ? (positions[0] + positions[positions.length - 1]) / 2
      : column++ * 166
    nodes.push({ version: v, position: { x, y: depth * 92 } })
    return x
  }
  for (const v of [...roots, ...all.values()])
    if (!visited.has(v.id)) visit(v, 0)
  return { nodes: nodes.reverse(), edges }
}

export function hasTrace(event: DesignJournalEvent) {
  return Boolean(event.details.turn_id) || event.details.ordinal != null
}

/** Only the journal can identify a baseline across interleaved projects. */
export function isHistoryBaseline(
  event: DesignJournalEvent,
  previous?: DesignJournalEvent,
): previous is DesignJournalEvent {
  return (
    !!previous &&
    previous.id !== event.id &&
    previous.id === event.previous_event_id &&
    previous.workspace_id === event.workspace_id &&
    previous.project_path === event.project_path
  )
}

export type HistoricalFile = {
  path: string
  before?: DesignJournalFile
  after?: DesignJournalFile
  status: "added" | "removed" | "modified" | "unchanged" | "recorded"
}

/** Compare manifests, never a task's live files or an unrelated adjacent event. */
export function historyFiles(
  event: DesignJournalEvent,
  previous?: DesignJournalEvent,
): HistoricalFile[] {
  const prior = isHistoryBaseline(event, previous) ? previous : undefined
  return compareFiles(event, prior)
}

function compareFiles(
  event: DesignJournalEvent,
  prior?: DesignJournalEvent,
): HistoricalFile[] {
  const complete = !!(
    event.revision &&
    prior?.revision &&
    !prior.truncated &&
    !event.truncated
  )
  const oldFiles = new Map(prior?.files.map((file) => [file.path, file]))
  const rows: HistoricalFile[] = event.files.map((after) => {
    const before = oldFiles.get(after.path)
    oldFiles.delete(after.path)
    return {
      path: after.path,
      before,
      after,
      status: before
        ? before.sha256 === after.sha256
          ? "unchanged"
          : "modified"
        : complete
          ? "added"
          : "recorded",
    }
  })
  if (complete)
    for (const before of oldFiles.values())
      rows.push({ path: before.path, before, status: "removed" })
  return rows.sort(
    (a, b) =>
      Number(a.status === "unchanged") - Number(b.status === "unchanged") ||
      a.path.localeCompare(b.path),
  )
}

/** Reject a misplaced response instead of labeling another file as this snapshot. */
export function verifiedText(
  snapshot: DesignSnapshot,
  eventId: string,
  file: DesignJournalFile,
): string {
  if (
    snapshot.event_id !== eventId ||
    file.path !== snapshot.path ||
    file.sha256 !== snapshot.sha256 ||
    typeof snapshot.content !== "string"
  )
    throw new Error("Mismatched history snapshot")
  return snapshot.content
}

type HistoricalParameter = {
  key: string
  before?: unknown
  after?: unknown
}
const objectValue = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x)
const ownValue = (obj: Record<string, unknown>, key: string) =>
  Object.getOwnPropertyDescriptor(obj, key)?.value as unknown

/** Explicit server deltas may predate the first available config snapshot. */
export function historyParameters(
  event: DesignJournalEvent,
  previous?: DesignJournalEvent,
) {
  const explicit = Object.entries(event.details.changes ?? {})
  if (explicit.length)
    return {
      compared: true,
      rows: explicit.map(([key, change]) => ({
        key,
        before: change.before,
        after: change.after,
      })) as HistoricalParameter[],
    }
  const prior = isHistoryBaseline(event, previous) ? previous.config : undefined
  return compareConfig(event.config, prior)
}

function compareConfig(
  config: DesignJournalEvent["config"],
  prior?: DesignJournalEvent["config"],
) {
  const compared = !!prior && !!config
  const rows: HistoricalParameter[] = []
  function compare(prefix: string, before: unknown, after: unknown) {
    if (objectValue(after) && (objectValue(before) || !prefix)) {
      const old = objectValue(before) ? before : {}
      const keys = new Set([...Object.keys(old), ...Object.keys(after)])
      for (const key of keys)
        compare(
          prefix ? `${prefix}.${key}` : key,
          ownValue(old, key),
          ownValue(after, key),
        )
    } else if (JSON.stringify(before) !== JSON.stringify(after))
      rows.push({ key: prefix, before, after })
  }
  if (config) compare("", prior, config)
  return { compared, rows }
}

/** Only exact task records can stand for a version in a cross-version comparison. */
export function latestVersionSnapshot(journal: DesignJournal) {
  const id = journal.task_id
  if (!id || journal.provenance !== "exact" || journal.source_task_id !== id)
    return
  return journal.events
    .slice()
    .reverse()
    .find((event) => event.task_id === id && event.revision)
}

/** Compare the last captured manifests, without claiming to know the fork-time state. */
export function parentComparison(
  journal: DesignJournal,
  parent: DesignJournal,
) {
  const parentId = journal.variants.find(
    (v) => v.id === journal.task_id,
  )?.parent_id
  if (
    !parentId ||
    parentId === journal.task_id ||
    parent.task_id !== parentId ||
    (journal.root_task_id && parent.root_task_id !== journal.root_task_id)
  )
    return
  const after = latestVersionSnapshot(journal)
  const before = latestVersionSnapshot(parent)
  if (!before || !after || before.truncated || after.truncated) return
  return {
    before,
    after,
    files: compareFiles(after, before).filter(
      (row) => row.status !== "unchanged",
    ),
    parameters: compareConfig(
      before.config ? after.config : null,
      before.config,
    ),
  }
}

/** Bound both the comparison matrix and rendered lines. Preserve final newlines. */
export function historyDiff(before: string, after: string): string | null {
  const a = before.split("\n"),
    b = after.split("\n")
  if (a.length + b.length > 6000 || a.length * b.length > 1_000_000) return null
  const matrix = Array.from(
    { length: a.length + 1 },
    () => new Uint16Array(b.length + 1),
  )
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      matrix[i][j] =
        a[i] === b[j]
          ? matrix[i + 1][j + 1] + 1
          : Math.max(matrix[i + 1][j], matrix[i][j + 1])
  const lines: string[] = []
  let i = 0,
    j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(`  ${a[i++]}`)
      j++
    } else if (
      j === b.length ||
      (i < a.length && matrix[i + 1][j] >= matrix[i][j + 1])
    )
      lines.push(`- ${a[i++]}`)
    else lines.push(`+ ${b[j++]}`)
  }
  return lines.join("\n")
}
