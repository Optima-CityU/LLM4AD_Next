import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  ApiError,
  type PaperAnnotationBatch,
  type PaperWorkspaceDetail,
} from "@/client"
import { usePaperRegionWorkbench } from "@/components/Paper/PaperRegionWorkbench"
import { localAnnotationError, usePaperServices } from "@/hooks/paperServices"
import type { PaperRegionAgentRequest } from "@/lib/paperRegions"
import {
  type AnnotationDraft,
  readProposalAnnotations,
  subscribeProposalAnnotations,
  writeProposalAnnotations,
} from "@/lib/proposalAnnotations"
import {
  appliedRemainder,
  buildRebuttalRequest,
  clearSubmittedNotes,
  isRebuttalResponseId,
  rebuttalResponses,
} from "@/lib/rebuttalAnnotations"

export type RebuttalScope = {
  workspaceId: string
  workspace?: PaperWorkspaceDetail
  onRequestAgent: (request: PaperRegionAgentRequest) => void
}

export function rebuttalDraftKey({ workspaceId, workspace }: RebuttalScope) {
  return JSON.stringify([
    "rebuttal",
    workspaceId,
    workspace?.active_source_version_id ?? null,
  ])
}

function previousDraft(base: string, regionId?: string) {
  const old = readProposalAnnotations(base)
  return {
    ...old,
    items: old.items.filter((item) => item.regionId === regionId),
    instruction: "",
    parentBatchId: undefined,
    stamp: crypto.randomUUID(),
  }
}

/** Reuse the region provider and the shared, cross-tab annotation draft store. */
export function useRebuttalAnnotations(
  props: RebuttalScope,
  regionId?: string,
) {
  const { workspaceId, workspace, onRequestAgent } = props
  const { regions: service, local } = usePaperServices()
  const provider = usePaperRegionWorkbench()
  const context =
    provider?.workspaceId === workspaceId &&
    (!workspace ||
      (workspace.id === workspaceId && workspace.mode === "manuscript"))
      ? provider
      : null
  const query = context?.query
  const responses = rebuttalResponses(
    query?.data?.regions ?? [],
    workspace?.rebuttal_entries,
  ).filter((region) => region.id === regionId)
  const batches = (query?.data?.batches ?? [])
    .filter((batch) => batch.items.some((item) => item.region_id === regionId))
    .map((batch) => ({
      ...batch,
      instruction: batch.items.every((item) => item.region_id === regionId)
        ? batch.instruction
        : "",
      items: batch.items.filter((item) => item.region_id === regionId),
    }))
  const base = rebuttalDraftKey(props)
  const scope = JSON.stringify([base, regionId])
  // Recover only this entry's old notes. Older workspace-wide guidance may
  // describe a different reviewer and must not accompany a new request.
  const previous = useMemo(
    () => previousDraft(base, regionId),
    [base, regionId],
  )
  const subscribe = useCallback(
    (listener: () => void) => subscribeProposalAnnotations(scope, listener),
    [scope],
  )
  const read = useCallback(() => {
    const stored = readProposalAnnotations(scope)
    return stored.stamp === "initial" && previous.items.length
      ? previous
      : stored
  }, [scope, previous])
  const draft = useSyncExternalStore(subscribe, read, read)
  const [error, setError] = useState<string | Error | null>(null)
  const [pending, setPending] = useState(false)
  const busy = useRef(false)
  const live = useRef(false)
  useLayoutEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  function update(
    change: (current: AnnotationDraft) => AnnotationDraft | null,
  ) {
    if (!regionId || !isRebuttalResponseId(regionId)) return false
    const next = change(read())
    if (!next) {
      setError("draftChanged")
      return false
    }
    writeProposalAnnotations(scope, { ...next, stamp: crypto.randomUUID() })
    setError(null)
    return true
  }

  async function run(action: () => Promise<void>) {
    if (busy.current || !context || !query?.data || query.isError) return false
    busy.current = true
    setPending(true)
    setError(null)
    try {
      await action()
      return live.current
    } catch (cause) {
      setError(
        localAnnotationError(local, cause) ??
          (cause instanceof ApiError && [404, 409, 422].includes(cause.status)
            ? "conflict"
            : "failed"),
      )
      return false
    } finally {
      void context.actions.refresh()
      busy.current = false
      setPending(false)
    }
  }

  function send(preview: AnnotationDraft) {
    if (read().stamp !== preview.stamp) {
      setError("draftChanged")
      return false
    }
    const requestBody = buildRebuttalRequest(preview, responses)
    if (
      !requestBody ||
      (preview.parentBatchId &&
        !batches.some(
          (batch) =>
            batch.id === preview.parentBatchId && batch.state === "candidate",
        ))
    ) {
      setError("conflict")
      return false
    }
    return run(async () => {
      // Persist a migrated draft's request identity before any network I/O.
      // A lost reply followed by a reload must retry the same command.
      if (readProposalAnnotations(scope).stamp === "initial")
        writeProposalAnnotations(scope, preview)
      const batch = await service.createAnnotationBatch({
        workspaceId,
        requestBody,
      })
      writeProposalAnnotations(scope, clearSubmittedNotes(read(), preview))
      if (live.current && batch.state === "queued") {
        onRequestAgent({
          kind: "annotation_batch",
          id: batch.id,
          prompt: batch.prompt,
        })
      }
    })
  }

  function decide(batch: PaperAnnotationBatch, selected?: string[]) {
    if (
      selected?.some(
        (id) =>
          !batch.items.some(
            (item) => item.id === id && item.region_id === regionId,
          ),
      )
    )
      return false
    return run(async () => {
      const target = { workspaceId, batchId: batch.id }
      const receipt = selected
        ? await service.applyAnnotationBatch({
            ...target,
            requestBody: { annotation_ids: selected },
          })
        : await service.rejectAnnotationBatch(target)
      // An older cross-review batch closes atomically. Return leftovers to
      // their owners without including them in this response's next request.
      for (const id of new Set(receipt.items.map((item) => item.region_id))) {
        if (!isRebuttalResponseId(id)) continue
        const targetKey = JSON.stringify([base, id])
        const stored =
          id === regionId ? read() : readProposalAnnotations(targetKey)
        const current =
          stored.stamp === "initial" ? previousDraft(base, id) : stored
        const items = receipt.items.filter((item) => item.region_id === id)
        writeProposalAnnotations(
          targetKey,
          appliedRemainder(current, { ...receipt, items }),
        )
      }
    })
  }

  return {
    draft,
    draftIsCurrent: () => read().stamp === draft.stamp,
    query,
    responses,
    batches,
    error,
    setError,
    pending,
    update,
    send,
    decide,
  }
}

export type RebuttalNotes = ReturnType<typeof useRebuttalAnnotations>
