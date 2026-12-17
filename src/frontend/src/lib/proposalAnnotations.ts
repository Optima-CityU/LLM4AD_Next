import type { PaperRegionSelection } from "@/client"

export type AnnotationDraftItem = {
  id: string
  regionId: string
  path: string
  baseRevision: string
  selection?: PaperRegionSelection
  displayText: string
  instruction: string
  checked: boolean
  stamp: string
}

export type AnnotationDraft = {
  items: AnnotationDraftItem[]
  instruction: string
  stamp: string
  parentBatchId?: string
}

export type AnnotationTarget = Pick<
  AnnotationDraftItem,
  "regionId" | "path" | "baseRevision" | "selection"
>

type Stored = {
  local: string | null | undefined
  session: string | null | undefined
}
type Persisted = { draft: AnnotationDraft; sequence: number }
type Snapshot = Persisted & { stored: Stored }
const snapshots = new Map<string, Snapshot>()
const listeners = new Map<string, Set<() => void>>()
const storageHandlers = new Map<string, (event: StorageEvent) => void>()
const annotationPrefix = "paper-chapter-annotations:"

function key(workspaceId: string): string {
  return annotationPrefix + encodeURIComponent(workspaceId)
}

/** Resolve the owner of a proposal or a legacy/current rebuttal draft key. */
export function annotationWorkspace(name: string): string | null {
  if (!name.startsWith(annotationPrefix)) return null
  try {
    const scope = decodeURIComponent(name.slice(annotationPrefix.length))
    if (!scope.startsWith("[")) return scope
    // Rebuttal scopes use [serializedBase, regionId], formerly just the base.
    let base: unknown = JSON.parse(scope)
    if (
      Array.isArray(base) &&
      base.length === 2 &&
      typeof base[0] === "string" &&
      (base[1] === null || typeof base[1] === "string")
    )
      base = JSON.parse(base[0])
    if (
      Array.isArray(base) &&
      base.length === 3 &&
      base[0] === "rebuttal" &&
      typeof base[1] === "string" &&
      (base[2] === null || typeof base[2] === "string")
    )
      return base[1]
  } catch {
    // Malformed encodings and scopes cannot establish ownership.
  }
  return null
}

function storage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return typeof window === "undefined" ? null : window[kind]
  } catch {
    return null
  }
}

function get(store: Storage | null, name: string): string | null | undefined {
  try {
    return store?.getItem(name)
  } catch {
    return undefined
  }
}

// Local exercise workspaces have a per-attempt namespace and no cross-tab draft.
function sessionOnly(name: string) {
  return /^research-demo-[\w-]+$/.test(annotationWorkspace(name) ?? "")
}

function stored(name: string): Stored {
  return {
    local: sessionOnly(name) ? null : get(storage("localStorage"), name),
    session: get(storage("sessionStorage"), name),
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function selection(value: unknown): value is PaperRegionSelection {
  const entry = record(value)
  return Boolean(
    entry &&
      Number.isSafeInteger(entry.start) &&
      Number.isSafeInteger(entry.end) &&
      (entry.start as number) >= 0 &&
      (entry.end as number) > (entry.start as number) &&
      typeof entry.original_text === "string" &&
      entry.original_text.length ===
        (entry.end as number) - (entry.start as number),
  )
}

function parse(raw: string | null | undefined): Persisted | null {
  if (raw == null) return null
  try {
    const saved = record(JSON.parse(raw))
    const envelope = saved?.schemaVersion === 1
    const value = envelope ? record(saved.draft) : saved
    const sequence = envelope ? saved.sequence : 0
    if (
      !value ||
      !Number.isSafeInteger(sequence) ||
      (sequence as number) < 0 ||
      (sequence as number) >= Number.MAX_SAFE_INTEGER ||
      !Array.isArray(value.items) ||
      typeof value.instruction !== "string" ||
      typeof value.stamp !== "string" ||
      (value.parentBatchId !== undefined &&
        typeof value.parentBatchId !== "string")
    )
      return null
    const ids = new Set<string>()
    for (const item of value.items) {
      const entry = record(item)
      if (
        !entry ||
        typeof entry.id !== "string" ||
        !entry.id ||
        ids.has(entry.id) ||
        typeof entry.regionId !== "string" ||
        !entry.regionId ||
        typeof entry.path !== "string" ||
        !entry.path ||
        typeof entry.baseRevision !== "string" ||
        !entry.baseRevision ||
        typeof entry.displayText !== "string" ||
        typeof entry.instruction !== "string" ||
        typeof entry.checked !== "boolean" ||
        typeof entry.stamp !== "string" ||
        (entry.selection !== undefined && !selection(entry.selection))
      )
        return null
      ids.add(entry.id)
    }
    return { draft: value as AnnotationDraft, sequence: sequence as number }
  } catch {
    return null
  }
}

function latest(saved: Stored): Persisted | null {
  const local = parse(saved.local)
  const session = parse(saved.session)
  return session && (!local || session.sequence > local.sequence)
    ? session
    : local
}

function persist(name: string, value: Persisted): Stored {
  const raw = JSON.stringify({ schemaVersion: 1, ...value })
  for (const kind of ["localStorage", "sessionStorage"] as const) {
    if (kind === "localStorage" && sessionOnly(name)) continue
    try {
      storage(kind)?.setItem(name, raw)
    } catch {
      // Keep the live snapshot and any other recoverable copy when storage fails.
    }
  }
  return stored(name)
}

function migrate(workspaceId: string): AnnotationDraftItem[] {
  const prefix = `paper-chapter-ai:${encodeURIComponent(workspaceId)}:`
  const entries = new Map<string, AnnotationDraftItem>()
  const seen = new Set<string>()
  // Legacy chapter panels persisted in the session store; persistent copies are
  // accepted only when no session copy of the same chapter has been recovered.
  for (const kind of ["sessionStorage", "localStorage"] as const) {
    const source = storage(kind)
    try {
      if (!source) continue
      for (let index = 0; index < source.length; index++) {
        const name = source.key(index)
        if (!name?.startsWith(prefix)) continue
        const encodedPath = name.slice(prefix.length)
        if (!encodedPath || encodedPath.includes(":")) continue
        try {
          const path = decodeURIComponent(encodedPath)
          if (!path || encodeURIComponent(path) !== encodedPath) continue
          if (seen.has(path)) continue
          // A session copy, including an intentionally cleared or unreadable
          // remark, must never revive an older persistent instruction.
          seen.add(path)
          const value = record(JSON.parse(source.getItem(name) ?? "null"))
          const scope = record(value?.scope)
          if (
            typeof value?.text !== "string" ||
            !value.text.trim() ||
            typeof value.stamp !== "string" ||
            typeof scope?.revision !== "string"
          )
            continue
          const selected = record(scope.selected)
          if (
            scope.selected !== undefined &&
            (!selected ||
              !selection(selected.selection) ||
              typeof selected.displayText !== "string")
          )
            continue
          // An exact legacy selection can await revision confirmation; an empty
          // revision alone cannot prove that the author chose a whole chapter.
          if (!scope.revision && !selected) continue
          entries.set(path, {
            id: crypto.randomUUID(),
            regionId: `proposal:${path}`,
            path,
            baseRevision: scope.revision || "legacy-unconfirmed",
            ...(selected
              ? { selection: selected.selection as PaperRegionSelection }
              : {}),
            displayText: selected ? (selected.displayText as string) : path,
            instruction: value.text,
            checked: true,
            stamp: value.stamp,
          })
        } catch {
          // A malformed scope or key cannot become a broader whole-chapter target.
        }
      }
    } catch {
      // Recover whatever was readable; never remove a legacy source copy.
    }
  }
  return [...entries.values()]
}

/**
 * Read a stable workspace snapshot, preserving explicit empty drafts.
 *
 * Args:
 *   workspaceId: The owning proposal workspace identifier.
 *
 * Returns:
 *   The same snapshot object until a write or storage change is observed.
 */
export function readProposalAnnotations(workspaceId: string): AnnotationDraft {
  const name = key(workspaceId)
  const saved = stored(name)
  const previous = snapshots.get(name)
  if (
    previous &&
    previous.stored.local === saved.local &&
    previous.stored.session === saved.session
  )
    return previous.draft
  const recovered = latest(saved)
  if (recovered) {
    if (previous && recovered.sequence < previous.sequence)
      return previous.draft
    snapshots.set(name, { ...recovered, stored: saved })
    return recovered.draft
  }
  // A failed read must not discard a newer live draft. Corrupt current data is
  // left untouched and also prevents migration from replacing its only copy.
  if (previous) return previous.draft
  const draft: AnnotationDraft = {
    items: [],
    instruction: "",
    stamp: "initial",
  }
  if (!sessionOnly(name) && saved.local === null && saved.session === null) {
    draft.items = migrate(workspaceId)
    if (draft.items.length) {
      draft.stamp = crypto.randomUUID()
      const recovered = { draft, sequence: 1 }
      snapshots.set(name, { ...recovered, stored: persist(name, recovered) })
      return draft
    }
  }
  snapshots.set(name, { draft, sequence: 0, stored: saved })
  return draft
}

/** Persist only an explicit author update; storage failure keeps it live. */
export function writeProposalAnnotations(
  workspaceId: string,
  draft: AnnotationDraft,
): void {
  const name = key(workspaceId)
  // Copy the JSON-shaped data so later caller mutation cannot change a snapshot.
  const snapshot = structuredClone(draft)
  const value = {
    draft: snapshot,
    sequence:
      Math.max(
        snapshots.get(name)?.sequence ?? 0,
        latest(stored(name))?.sequence ?? 0,
      ) + 1,
  }
  snapshots.set(name, { ...value, stored: persist(name, value) })
  for (const listener of listeners.get(name) ?? []) listener()
}

/** Observe local and other-document updates without owning a submission loop. */
export function subscribeProposalAnnotations(
  workspaceId: string,
  callback: () => void,
): () => void {
  const name = key(workspaceId)
  const callbacks = listeners.get(name) ?? new Set<() => void>()
  callbacks.add(callback)
  listeners.set(name, callbacks)
  if (!storageHandlers.has(name) && !sessionOnly(name)) {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== name) return
      if (event.storageArea && event.storageArea !== storage("localStorage"))
        return
      readProposalAnnotations(workspaceId)
      // A consumer may have read the new snapshot before this queued event.
      for (const listener of listeners.get(name) ?? []) listener()
    }
    storageHandlers.set(name, onStorage)
    if (typeof window !== "undefined")
      window.addEventListener("storage", onStorage)
  }
  return () => {
    callbacks.delete(callback)
    if (!callbacks.size) {
      listeners.delete(name)
      const handler = storageHandlers.get(name)
      if (typeof window !== "undefined" && handler)
        window.removeEventListener("storage", handler)
      storageHandlers.delete(name)
    }
  }
}

function sameChapter(
  first: AnnotationTarget,
  second: AnnotationTarget,
): boolean {
  return (
    first.regionId === second.regionId &&
    first.path === second.path &&
    first.baseRevision === second.baseRevision
  )
}

/** Return the existing author-owned identity for an exactly repeated target. */
export function findDuplicateProposalAnnotation(
  items: readonly AnnotationDraftItem[],
  target: AnnotationTarget,
): AnnotationDraftItem | undefined {
  return items.find((item) => {
    if (!sameChapter(item, target)) return false
    const first = item.selection
    const second = target.selection
    return !first || !second
      ? first === second
      : first.start === second.start &&
          first.end === second.end &&
          first.original_text === second.original_text
  })
}

/** Compare exact half-open ranges only within the same captured chapter. */
export function proposalAnnotationTargetsOverlap(
  first: AnnotationTarget,
  second: AnnotationTarget,
): boolean {
  if (!sameChapter(first, second)) return false
  return !first.selection || !second.selection
    ? true
    : first.selection.start < second.selection.end &&
        second.selection.start < first.selection.end
}

/** List conflicting identities; callers pass the subset they intend to submit. */
export function proposalAnnotationOverlaps(
  items: readonly AnnotationDraftItem[],
): [string, string][] {
  const overlaps: [string, string][] = []
  for (let first = 0; first < items.length; first++)
    for (let second = first + 1; second < items.length; second++)
      if (proposalAnnotationTargetsOverlap(items[first], items[second]))
        overlaps.push([items[first].id, items[second].id])
  return overlaps
}
