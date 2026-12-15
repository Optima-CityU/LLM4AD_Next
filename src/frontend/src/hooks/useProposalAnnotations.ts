import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useState, useSyncExternalStore } from "react"
import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperRegion,
} from "@/client"
import { usePaperServices } from "@/hooks/paperServices"
import {
  PaperRegionError,
  paperRegionKeys,
  usePaperRegions,
} from "@/hooks/usePaperRegions"
import { paperWorkspaceKeys } from "@/hooks/usePapers"
import type { PaperRegionSelection } from "@/lib/paperRegions"
import {
  type AnnotationDraft,
  type AnnotationDraftItem,
  findDuplicateProposalAnnotation,
  proposalAnnotationOverlaps,
  readProposalAnnotations,
  subscribeProposalAnnotations,
  writeProposalAnnotations,
} from "@/lib/proposalAnnotations"
import { authFetch } from "@/utils/auth"

export type AnnotationAgentRequest = {
  id: string
  prompt: string
  kind?: "annotation_batch"
}

type Attempt = { payload: string; key: string }
type Submission = Record<string, string>

function stored<T>(key: string): T | null {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? "null") as T | null
  } catch {
    return null
  }
}

function persist(key: string, value: unknown) {
  try {
    if (value === null) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    // The current operation and workspace draft remain usable without storage.
  }
}

const attempts = new Map<string, Attempt>()
const submissions = new Map<string, Submission>()
const creating = new Set<string>()
const deciding = new Set<string>()

/** Check the captured source without searching for a similar passage. */
export function annotationTargetState(
  item: AnnotationDraftItem,
  regions: readonly PaperRegion[],
): "current" | "stale" | "selection" | "removed" {
  const region = regions.find(
    (candidate) =>
      candidate.id === item.regionId &&
      candidate.kind === "proposal_section" &&
      candidate.title === item.path,
  )
  if (!region) return "removed"
  const selection = item.selection
  if (
    selection &&
    (!Number.isSafeInteger(selection.start) ||
      !Number.isSafeInteger(selection.end) ||
      selection.start < 0 ||
      selection.end <= selection.start ||
      selection.end > region.content.length ||
      region.content.slice(selection.start, selection.end) !==
        selection.original_text)
  )
    return "selection"
  return region.revision === item.baseRevision ? "current" : "stale"
}

/** Return overlapping checked targets; adjacent UTF-16 ranges remain valid. */
export function overlappingAnnotations(items: readonly AnnotationDraftItem[]) {
  const conflicts = new Set<string>()
  for (const [first, second] of proposalAnnotationOverlaps(
    items.filter((item) => item.checked),
  )) {
    conflicts.add(first)
    conflicts.add(second)
  }
  return conflicts
}

async function annotationRequest<T>(
  workspaceId: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const root = `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${encodeURIComponent(workspaceId)}`
  const response = await authFetch(`${root}/annotation-batches${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok)
    throw new PaperRegionError(response.status, `HTTP ${response.status}`)
  return response.json()
}

/** Share local remarks and use the existing regional cache for durable batches. */
export function useProposalAnnotations(workspaceId: string) {
  const service = usePaperServices()
  const client = useQueryClient()
  const query = usePaperRegions(workspaceId)
  const attemptKey = `paper-annotations:${encodeURIComponent(workspaceId)}:attempt`
  const receiptKey = (batchId: string) => `${attemptKey}:submitted:${batchId}`

  // The panel unmounts while reading. Keep only chosen IDs with the batch's tab-local receipt.
  const [selections, setSelections] = useState<Record<string, string[]>>({})
  const selectionKey = (id: string) => `${receiptKey(id)}:selection`
  const selectionFor = (batch: PaperAnnotationBatch) => {
    const key = selectionKey(batch.id)
    const saved = selections[key] ?? stored<unknown>(key)
    return new Set<string>(
      Array.isArray(saved) && saved.every((id) => typeof id === "string")
        ? saved
        : batch.items.map((item) => item.id),
    )
  }
  const saveSelection = (
    batchId: string,
    selected: ReadonlySet<string> | null,
  ) => {
    const key = selectionKey(batchId)
    const ids = selected && [...selected]
    persist(key, ids)
    setSelections((previous) => {
      const next = { ...previous }
      if (ids) next[key] = ids
      else delete next[key]
      return next
    })
  }
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeProposalAnnotations(workspaceId, listener),
    [workspaceId],
  )
  const getSnapshot = useCallback(
    () => readProposalAnnotations(workspaceId),
    [workspaceId],
  )
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const update = (change: (current: AnnotationDraft) => AnnotationDraft) => {
    const current = readProposalAnnotations(workspaceId)
    const next = change(current)
    if (next !== current) writeProposalAnnotations(workspaceId, next)
  }
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({
        queryKey: paperRegionKeys.snapshot(workspaceId),
      }),
      client.invalidateQueries({
        queryKey: paperWorkspaceKeys.detail(workspaceId),
      }),
    ])
  const changeItem = (
    id: string,
    patch: Partial<Pick<AnnotationDraftItem, "instruction" | "checked">>,
  ) => {
    update((current) => ({
      ...current,
      stamp: crypto.randomUUID(),
      items: current.items.map((item) =>
        item.id === id
          ? { ...item, ...patch, stamp: crypto.randomUUID() }
          : item,
      ),
    }))
  }
  const add = (
    region: PaperRegion,
    selected?: { selection: PaperRegionSelection; displayText: string },
  ) => {
    const current = readProposalAnnotations(workspaceId)
    const existing = findDuplicateProposalAnnotation(current.items, {
      regionId: region.id,
      path: region.title,
      baseRevision: region.revision,
      ...(selected ? { selection: selected.selection } : {}),
    })
    if (existing) return existing.id
    const item: AnnotationDraftItem = {
      id: crypto.randomUUID(),
      regionId: region.id,
      path: region.title,
      baseRevision: region.revision,
      ...(selected ? { selection: { ...selected.selection } } : {}),
      displayText: selected?.displayText ?? "",
      instruction: "",
      checked: true,
      stamp: crypto.randomUUID(),
    }
    update((value) => ({
      ...value,
      items: [...value.items, item],
      stamp: crypto.randomUUID(),
    }))
    return item.id
  }
  const submit = async () => {
    if (creating.has(workspaceId)) return null
    const captured = readProposalAnnotations(workspaceId)
    const selected = captured.items.filter((item) => item.checked)
    const regions = query.data?.regions ?? []
    if (
      !selected.length ||
      selected.length > 50 ||
      overlappingAnnotations(selected).size ||
      selected.some(
        (item) =>
          !item.instruction.trim() ||
          item.instruction.length > 50_000 ||
          annotationTargetState(item, regions) !== "current",
      ) ||
      captured.instruction.length > 50_000
    )
      return null
    const payload = {
      items: selected.map((item) => ({
        id: item.id,
        region_id: item.regionId,
        base_revision: item.baseRevision,
        instruction: item.instruction,
        selection: item.selection ?? null,
      })),
      instruction: captured.instruction,
      parent_batch_id: captured.parentBatchId ?? null,
    }
    const fingerprint = JSON.stringify(payload)
    let attempt = attempts.get(workspaceId) ?? stored<Attempt>(attemptKey)
    if (
      attempt?.payload !== fingerprint ||
      typeof attempt.key !== "string" ||
      !attempt.key
    )
      attempt = { payload: fingerprint, key: crypto.randomUUID() }
    attempts.set(workspaceId, attempt)
    persist(attemptKey, attempt)
    creating.add(workspaceId)
    try {
      const body: PaperAnnotationBatchCreate = {
        ...payload,
        idempotency_key: attempt.key,
      }
      const batch = service.local
        ? await service.regions.createAnnotationBatch({
            workspaceId,
            requestBody: body,
          })
        : await annotationRequest<PaperAnnotationBatch>(workspaceId, "", body)
      const stamps = Object.fromEntries(
        selected.map((item) => [item.id, item.stamp]),
      )
      const submissionKey = receiptKey(batch.id)
      submissions.set(submissionKey, stamps)
      persist(submissionKey, stamps)
      update((current) => ({
        ...current,
        items: current.items.map((item) =>
          stamps[item.id] === item.stamp ? { ...item, checked: false } : item,
        ),
        ...(current.stamp === captured.stamp
          ? { instruction: "", parentBatchId: undefined }
          : {}),
        stamp: crypto.randomUUID(),
      }))
      attempts.delete(workspaceId)
      persist(attemptKey, null)
      void refresh()
      return batch
    } catch (error) {
      void refresh()
      throw error
    } finally {
      creating.delete(workspaceId)
    }
  }
  const decide = async (
    batch: PaperAnnotationBatch,
    action: "apply" | "reject",
    annotationIds: string[] = [],
  ) => {
    const operation = `${workspaceId}:${batch.id}`
    if (deciding.has(operation)) return null
    deciding.add(operation)
    try {
      const result = service.local
        ? action === "apply"
          ? await service.regions.applyAnnotationBatch({
              workspaceId,
              batchId: batch.id,
              requestBody: { annotation_ids: annotationIds },
            })
          : await service.regions.rejectAnnotationBatch({
              workspaceId,
              batchId: batch.id,
            })
        : await annotationRequest<PaperAnnotationBatch>(
            workspaceId,
            `/${encodeURIComponent(batch.id)}/${action}`,
            action === "apply" ? { annotation_ids: annotationIds } : undefined,
          )
      if (action === "apply") {
        const key = receiptKey(batch.id)
        const stamps = submissions.get(key) ?? stored<Submission>(key) ?? {}
        const approved = new Set(annotationIds)
        update((current) => ({
          ...current,
          items: current.items.filter(
            (item) => !approved.has(item.id) || stamps[item.id] !== item.stamp,
          ),
          stamp: crypto.randomUUID(),
        }))
      }
      await refresh()
      saveSelection(batch.id, null)
      return result
    } catch (error) {
      void refresh()
      throw error
    } finally {
      deciding.delete(operation)
    }
  }
  const followUp = (batch: PaperAnnotationBatch) => {
    if (batch.state !== "candidate") return
    update((current) => {
      const existing = new Map(current.items.map((item) => [item.id, item]))
      const members = new Set(batch.items.map((item) => item.id))
      const items = current.items.map((item) => ({
        ...item,
        checked: members.has(item.id),
      }))
      for (const item of batch.items) {
        if (existing.has(item.id)) continue
        items.push({
          id: item.id,
          regionId: item.region_id,
          path: item.title,
          baseRevision: item.base_revision,
          ...(item.selection ? { selection: item.selection } : {}),
          displayText: item.selection?.original_text ?? "",
          instruction: item.instruction,
          checked: true,
          stamp: crypto.randomUUID(),
        })
      }
      return {
        ...current,
        items,
        parentBatchId: batch.id,
        stamp: crypto.randomUUID(),
      }
    })
  }
  return {
    draft,
    query,
    regions: query.data?.regions ?? [],
    batches: query.data?.batches ?? [],
    selectionFor,
    saveSelection,
    add,
    retargetItem: (
      id: string,
      region: PaperRegion,
      selected: { selection: PaperRegionSelection; displayText: string },
    ) => {
      const item = readProposalAnnotations(workspaceId).items.find(
        (value) => value.id === id,
      )
      if (
        !item ||
        item.regionId !== region.id ||
        item.path !== region.title ||
        region.kind !== "proposal_section" ||
        region.content.slice(
          selected.selection.start,
          selected.selection.end,
        ) !== selected.selection.original_text
      )
        return null
      update((current) => ({
        ...current,
        stamp: crypto.randomUUID(),
        items: current.items.map((value) =>
          value.id === id
            ? {
                ...value,
                baseRevision: region.revision,
                selection: { ...selected.selection },
                displayText: selected.displayText,
                stamp: crypto.randomUUID(),
              }
            : value,
        ),
      }))
      return id
    },
    changeItem,
    removeItem: (id: string) =>
      update((current) => ({
        ...current,
        items: current.items.filter((item) => item.id !== id),
        stamp: crypto.randomUUID(),
      })),
    setInstruction: (instruction: string) =>
      update((current) => ({
        ...current,
        instruction,
        stamp: crypto.randomUUID(),
      })),
    confirmItem: (id: string) => {
      const item = readProposalAnnotations(workspaceId).items.find(
        (value) => value.id === id,
      )
      if (
        !item ||
        annotationTargetState(item, query.data?.regions ?? []) !== "stale"
      )
        return
      const region = query.data?.regions.find(
        (value) => value.id === item.regionId,
      )
      if (!region) return
      update((current) => ({
        ...current,
        stamp: crypto.randomUUID(),
        items: current.items.map((value) =>
          value.id === id
            ? {
                ...value,
                baseRevision: region.revision,
                stamp: crypto.randomUUID(),
              }
            : value,
        ),
      }))
    },
    submit,
    decide,
    followUp,
    cancelFollowUp: () =>
      update((current) => ({
        ...current,
        parentBatchId: undefined,
        stamp: crypto.randomUUID(),
      })),
    refresh,
  }
}

export type ProposalAnnotations = ReturnType<typeof useProposalAnnotations>
