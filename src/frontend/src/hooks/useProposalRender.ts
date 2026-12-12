import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import type { PaperRenderRequest } from "@/client"
import {
  type ProposalRenderRevision,
  proposalRenderKey,
} from "@/lib/proposalDocument"
import {
  type ProposalRenderAttempt,
  type ProposalRenderErrorKind,
  type ProposalRenderPhase,
  type ProposalRenderResult,
  proposalRenderBuildMatches,
  proposalRenderErrorKind,
  proposalRenderExportAllowed,
  proposalRenderPollInterval,
  proposalRenderRecovery,
  proposalRenderRevisionsEqual,
  proposalRenderSourceMatches,
} from "@/lib/proposalRender"
import { authFetch } from "@/utils/auth"

export type { ProposalRenderResult } from "@/lib/proposalRender"

type Attempt = ProposalRenderAttempt & {
  id: number
  errorKind: ProposalRenderErrorKind
  result?: ProposalRenderResult
}
type Flight = {
  attempt: Attempt
  origin: ProposalRenderRevision
  targetSeen: boolean
  resolve: (result: ProposalRenderResult | null) => void
  controller: AbortController
}
type Active = { workspaceId: string; revision: ProposalRenderRevision }

function copyRevision(
  revision: ProposalRenderRevision,
): ProposalRenderRevision {
  return { ...revision, entryPaths: [...revision.entryPaths] }
}

function renderUrl(revision: ProposalRenderRevision) {
  const query = new URLSearchParams({ entry_path: revision.entryPaths[0] })
  for (const path of revision.entryPaths) query.append("entry_paths", path)
  return `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/source-versions/${encodeURIComponent(revision.sourceVersionId)}/render?${query}`
}

function requestError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { status })
}

function conflict() {
  return Object.assign(new Error("Render source or build changed"), {
    errorKind: "conflict" as const,
  })
}

function validateRender(
  result: ProposalRenderResult,
  revision: ProposalRenderRevision,
) {
  if (!proposalRenderSourceMatches(result, revision)) throw conflict()
  return result
}

/** Allow only the acknowledged source transition made by this confirmation. */
function permitsSource(owner: Flight, active: Active): boolean {
  if (owner.attempt.workspaceId !== active.workspaceId) return false
  if (owner.attempt.phase === "validating") return true
  if (proposalRenderRevisionsEqual(owner.attempt.revision, active.revision)) {
    owner.targetSeen = true
    return true
  }
  return (
    !owner.targetSeen &&
    proposalRenderRevisionsEqual(owner.origin, active.revision)
  )
}

/** Read immutable builds; only explicit confirmation may validate and compile. */
export function useProposalRender({
  workspaceId,
  revision,
  enabled,
  onBeforeRender,
}: {
  workspaceId: string
  revision: ProposalRenderRevision
  enabled: boolean
  onBeforeRender: () => Promise<ProposalRenderRevision>
}) {
  const client = useQueryClient()
  const active = useRef<Active>({ workspaceId, revision })
  active.current = { workspaceId, revision: copyRevision(revision) }
  const mounted = useRef(true)
  const sequence = useRef(0)
  const flight = useRef<Flight | null>(null)
  const retiredRead = useRef<Flight | null>(null)
  const [attempt, setAttempt] = useState<Attempt | null>(null)
  const [retained, setRetained] = useState<
    Record<string, ProposalRenderResult>
  >({})
  const latestAttempt = useRef<Attempt | null>(null)
  latestAttempt.current = attempt

  const finish = useCallback(
    (
      owner: Flight,
      phase: "ready" | "failed" | "conflict",
      errorKind: ProposalRenderErrorKind,
      result?: ProposalRenderResult,
      keepResponseRead = false,
    ) => {
      if (
        !mounted.current ||
        flight.current !== owner ||
        active.current.workspaceId !== owner.attempt.workspaceId
      )
        return
      // Retire before resolving callers: their next confirmation owns a new flight.
      flight.current = null
      owner.attempt = { ...owner.attempt, phase, errorKind, result }
      latestAttempt.current = owner.attempt
      setAttempt(owner.attempt)
      if (result?.status === "ready")
        setRetained((previous) => ({
          ...previous,
          [owner.attempt.workspaceId]: result,
        }))
      owner.resolve(result ?? null)
      if (keepResponseRead) {
        retiredRead.current?.controller.abort()
        retiredRead.current = owner
      } else owner.controller.abort()
    },
    [],
  )

  const retainRetiredReady = useCallback(
    (owner: Flight, result: ProposalRenderResult) => {
      if (
        !mounted.current ||
        retiredRead.current !== owner ||
        owner.controller.signal.aborted ||
        active.current.workspaceId !== owner.attempt.workspaceId ||
        sequence.current !== owner.attempt.id ||
        flight.current ||
        result.status !== "ready" ||
        !proposalRenderBuildMatches(
          result,
          owner.attempt.revision,
          owner.attempt.expectedBuildId,
        )
      )
        return
      const currentResult = client.getQueryData<ProposalRenderResult | null>(
        proposalRenderKey(active.current.workspaceId, active.current.revision),
      )
      if (
        currentResult?.status === "ready" &&
        proposalRenderBuildMatches(currentResult, active.current.revision)
      )
        return
      client.setQueryData(
        proposalRenderKey(owner.attempt.workspaceId, owner.attempt.revision),
        result,
      )
      setRetained((previous) => {
        if (
          active.current.workspaceId !== owner.attempt.workspaceId ||
          sequence.current !== owner.attempt.id ||
          flight.current
        )
          return previous
        const existing = previous[owner.attempt.workspaceId]
        return existing?.status === "ready" &&
          proposalRenderBuildMatches(existing, active.current.revision)
          ? previous
          : { ...previous, [owner.attempt.workspaceId]: result }
      })
    },
    [client],
  )

  const ownAttempt = attempt?.workspaceId === workspaceId ? attempt : null
  const owner = flight.current
  const rendering = Boolean(
    owner &&
      owner.attempt.workspaceId === workspaceId &&
      owner.attempt.phase === "rendering" &&
      permitsSource(owner, active.current),
  )
  const requested = rendering && owner ? owner.attempt.revision : revision
  const stored = useQuery({
    queryKey: proposalRenderKey(workspaceId, requested),
    queryFn: async ({ signal }): Promise<ProposalRenderResult | null> => {
      // Only a read started for this rendering operation can settle it. Cached
      // timestamps or a read already in flight before confirmation are not proof.
      const observing = flight.current
      const observingOwner =
        observing?.attempt.phase === "rendering" &&
        observing.attempt.workspaceId === workspaceId &&
        proposalRenderRevisionsEqual(observing.attempt.revision, requested)
          ? observing
          : null
      const observedAttemptId =
        observingOwner?.attempt.id ?? latestAttempt.current?.id ?? null
      const response = await authFetch(renderUrl(requested), { signal })
      if (!response.ok) throw requestError(response.status)
      const payload = await response.json()
      const result = payload ? validateRender(payload, requested) : null
      if (signal.aborted) throw new DOMException("Aborted", "AbortError")
      if (
        observingOwner &&
        flight.current === observingOwner &&
        mounted.current &&
        permitsSource(observingOwner, active.current)
      ) {
        const expected = result?.expected_build_id
        if (typeof expected === "string" && expected) {
          if (
            observingOwner.attempt.expectedBuildId &&
            observingOwner.attempt.expectedBuildId !== expected
          ) {
            finish(observingOwner, "conflict", "conflict")
            return result
          }
          observingOwner.attempt = {
            ...observingOwner.attempt,
            expectedBuildId: expected,
          }
        }
        const recovered = proposalRenderRecovery(
          observingOwner.attempt,
          workspaceId,
          requested,
          result,
        )
        // A ready content-addressed build is reusable. A stored failure may be
        // from an earlier compile of the same inputs, so it cannot end a retry.
        if (recovered?.phase === "ready")
          finish(
            observingOwner,
            recovered.phase,
            recovered.errorKind,
            recovered.result,
          )
      }
      const terminal = latestAttempt.current
      if (
        !flight.current &&
        mounted.current &&
        terminal?.id === observedAttemptId &&
        terminal?.workspaceId === workspaceId &&
        terminal.phase === "failed" &&
        terminal.errorKind !== "source_failed" &&
        active.current.workspaceId === workspaceId &&
        proposalRenderRevisionsEqual(active.current.revision, requested) &&
        proposalRenderBuildMatches(
          result,
          requested,
          terminal.expectedBuildId,
        ) &&
        result
      ) {
        const recovered: Attempt = {
          ...terminal,
          phase: result.status === "ready" ? "ready" : "failed",
          errorKind: result.status === "ready" ? null : "render_failed",
          result,
        }
        latestAttempt.current = recovered
        setAttempt(recovered)
      }
      return result
    },
    enabled: enabled && Boolean(requested.sourceVersionId),
    staleTime: Infinity,
    retry: false,
    refetchInterval: proposalRenderPollInterval(
      rendering && owner ? owner.attempt : null,
      workspaceId,
      requested,
    ),
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  })

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const previous = flight.current
      flight.current = null
      previous?.controller.abort()
      previous?.resolve(null)
      retiredRead.current?.controller.abort()
      retiredRead.current?.resolve(null)
      retiredRead.current = null
    }
  }, [])

  const revisionIdentity = JSON.stringify(revision)
  useEffect(() => {
    if (
      active.current.workspaceId !== workspaceId ||
      JSON.stringify(active.current.revision) !== revisionIdentity
    )
      return
    if (retiredRead.current?.attempt.workspaceId !== workspaceId) {
      retiredRead.current?.controller.abort()
      retiredRead.current = null
    }
    const current = flight.current
    if (!current) return
    if (current.attempt.workspaceId !== active.current.workspaceId) {
      flight.current = null
      current.controller.abort()
      current.resolve(null)
    } else if (!permitsSource(current, active.current)) {
      finish(current, "conflict", "conflict", undefined, true)
    }
  }, [workspaceId, revisionIdentity, finish])

  useEffect(() => {
    const result = stored.data
    if (
      result?.status === "ready" &&
      active.current.workspaceId === workspaceId
    )
      setRetained((previous) =>
        previous[workspaceId] === result
          ? previous
          : { ...previous, [workspaceId]: result },
      )
  }, [stored.data, workspaceId])

  useEffect(() => {
    const current = flight.current
    if (!rendering || !current || current.attempt.id !== attempt?.id) return
    const queryKey = proposalRenderKey(workspaceId, current.attempt.revision)
    // Start a scoped read even if the cache is fresh, replacing any pre-submit
    // read so an old renderer fingerprint cannot masquerade as current proof.
    void client.cancelQueries({ queryKey, exact: true }).then(() => {
      if (flight.current === current && permitsSource(current, active.current))
        return client.invalidateQueries({ queryKey, exact: true })
    })
  }, [attempt?.id, rendering, client, workspaceId])

  const confirm = (
    appliedRevision?: ProposalRenderRevision,
  ): Promise<ProposalRenderResult | null> => {
    if (!mounted.current || active.current.workspaceId !== workspaceId)
      return Promise.resolve(null)
    const previous = flight.current
    if (previous?.attempt.workspaceId === workspaceId)
      return Promise.resolve(null)
    if (previous) {
      flight.current = null
      previous.controller.abort()
      previous.resolve(null)
    }
    retiredRead.current?.controller.abort()
    retiredRead.current = null
    return new Promise((resolve) => {
      const current: Flight = {
        attempt: {
          workspaceId,
          id: ++sequence.current,
          revision: copyRevision(active.current.revision),
          expectedBuildId: null,
          phase: "validating",
          errorKind: null,
        },
        origin: copyRevision(active.current.revision),
        targetSeen: false,
        controller: new AbortController(),
        resolve,
      }
      flight.current = current
      latestAttempt.current = current.attempt
      setAttempt(current.attempt)
      const owned = () =>
        mounted.current &&
        flight.current === current &&
        active.current.workspaceId === workspaceId
      const run = async () => {
        try {
          const saved = copyRevision(
            appliedRevision ?? (await onBeforeRender()),
          )
          if (!owned()) return
          current.attempt = {
            ...current.attempt,
            revision: saved,
            phase: "rendering",
          }
          latestAttempt.current = current.attempt
          if (
            !saved.sourceVersionId ||
            !saved.sourceHash ||
            !saved.entryPaths.length ||
            !permitsSource(current, active.current)
          )
            throw conflict()
          setAttempt(current.attempt)
          const response = await authFetch(renderUrl(saved), {
            method: "POST",
            signal: current.controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              entry_paths: saved.entryPaths,
              expected_source_hash: saved.sourceHash,
            } satisfies PaperRenderRequest),
          })
          if (!owned() && retiredRead.current !== current) return
          if (!response.ok) throw requestError(response.status)
          const result = validateRender(await response.json(), saved)
          if (retiredRead.current === current) {
            retainRetiredReady(current, result)
            return
          }
          if (!owned()) return
          if (!permitsSource(current, active.current)) {
            finish(current, "conflict", "conflict", undefined, true)
            retainRetiredReady(current, result)
            return
          }
          const recovered = proposalRenderRecovery(
            current.attempt,
            workspaceId,
            saved,
            result,
          )
          if (!recovered) throw conflict()
          await client.cancelQueries({
            queryKey: proposalRenderKey(workspaceId, saved),
            exact: true,
          })
          if (!owned()) return
          if (!permitsSource(current, active.current)) {
            finish(current, "conflict", "conflict", undefined, true)
            retainRetiredReady(current, result)
            return
          }
          client.setQueryData(proposalRenderKey(workspaceId, saved), result)
          finish(current, recovered.phase, recovered.errorKind, result)
        } catch (error) {
          if (!owned()) return
          const kind = permitsSource(current, active.current)
            ? proposalRenderErrorKind(
                error,
                current.attempt.phase === "validating"
                  ? "validating"
                  : "rendering",
              )
            : "conflict"
          finish(current, kind === "conflict" ? "conflict" : "failed", kind)
        } finally {
          if (retiredRead.current === current) {
            retiredRead.current = null
            current.controller.abort()
          }
        }
      }
      void run()
    })
  }

  const relevantAttempt =
    ownAttempt &&
    (proposalRenderRevisionsEqual(ownAttempt.revision, requested) ||
      ownAttempt.phase === "validating" ||
      ownAttempt.phase === "conflict")
      ? ownAttempt
      : null
  const pending = relevantAttempt?.phase === "validating" || rendering
  const result =
    stored.data?.status === "ready"
      ? stored.data
      : (retained[workspaceId] ?? null)
  const verified = Boolean(
    result &&
      stored.data === result &&
      proposalRenderBuildMatches(result, revision) &&
      result.status === "ready",
  )
  const errorKind: ProposalRenderErrorKind =
    (relevantAttempt?.phase === "conflict" ? "conflict" : null) ??
    (stored.isError
      ? proposalRenderErrorKind(stored.error, "loading")
      : stored.data?.status === "failed" &&
          proposalRenderBuildMatches(stored.data, revision)
        ? "render_failed"
        : (relevantAttempt?.errorKind ?? null))
  const phase: ProposalRenderPhase =
    pending && relevantAttempt
      ? relevantAttempt.phase
      : errorKind === "conflict"
        ? "conflict"
        : errorKind
          ? "failed"
          : verified
            ? "ready"
            : "idle"
  return {
    confirm,
    result,
    stale: Boolean(result && (!verified || pending)),
    pending,
    failed: phase === "failed",
    diagnostics:
      stored.data?.diagnostics ?? relevantAttempt?.result?.diagnostics ?? [],
    available: Boolean(
      stored.data || result || relevantAttempt || stored.isError,
    ),
    phase,
    errorKind,
    refresh: () => stored.refetch({ cancelRefetch: false }),
    canExport: Boolean(
      !pending &&
        phase !== "conflict" &&
        verified &&
        proposalRenderExportAllowed(result) &&
        (result?.pdf_url ||
          result?.typst_url ||
          result?.files?.some((file) => file.url)),
    ),
  }
}
