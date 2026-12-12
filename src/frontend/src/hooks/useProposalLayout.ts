import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"

import type { LayoutJob } from "@/client"
import { paperWorkspaceKeys } from "@/hooks/usePapers"
import { readAgentEventStream } from "@/lib/agentBridge"
import {
  type ProposalRenderRevision,
  proposalRenderKey,
} from "@/lib/proposalDocument"
import { proposalRenderBuildMatches } from "@/lib/proposalRender"
import { authFetch } from "@/utils/auth"

export type ProposalLayoutError =
  | "network"
  | "conflict"
  | "busy"
  | "model"
  | "permission"
  | "failed"
const activeStates = new Set<LayoutJob["state"]>([
  "queued",
  "planning",
  "compiling",
  "checking",
  "repairing",
])
const terminalStates = new Set<LayoutJob["state"]>([
  "ready",
  "needs_review",
  "failed",
  "cancelled",
  "interrupted",
])
type LayoutAdaptation = NonNullable<LayoutJob["adaptation"]>
type Intent = {
  fingerprint: string
  jobId: string
  adaptation?: LayoutAdaptation
}
const intents = new Map<string, Intent>()

class LayoutRequestError extends Error {
  constructor(
    public status: number,
    public kind: ProposalLayoutError,
  ) {
    super(kind)
  }
}

function revisionKey(revision: ProposalRenderRevision | null) {
  return revision
    ? JSON.stringify([
        revision.sourceVersionId,
        revision.sourceHash,
        revision.entryPaths,
      ])
    : ""
}

function matches(
  job: LayoutJob,
  workspaceId: string,
  revision: ProposalRenderRevision | null,
) {
  return Boolean(
    revision &&
      job.workspace_id === workspaceId &&
      job.source_version_id === revision.sourceVersionId &&
      job.source_hash === revision.sourceHash &&
      JSON.stringify(job.entry_paths) === JSON.stringify(revision.entryPaths),
  )
}

function checkedResult(
  job: LayoutJob,
  revision: ProposalRenderRevision | null,
) {
  const validation = job.result?.validation
  const pages = validation?.page_count ?? 0
  return Boolean(
    revision &&
      ["ready", "needs_review"].includes(job.state ?? "") &&
      job.result?.status === "ready" &&
      proposalRenderBuildMatches(job.result, revision) &&
      validation &&
      ["passed", "needs_review"].includes(validation.status) &&
      Number.isSafeInteger(pages) &&
      pages > 0 &&
      validation.checked_pages === pages &&
      !validation.checks?.some((check) => check.severity === "error") &&
      !job.issues?.some((issue) => issue.severity === "error"),
  )
}

function requiresWarnings(job: LayoutJob) {
  return (
    job.state === "needs_review" ||
    job.result?.validation?.status === "needs_review" ||
    Boolean(job.issues?.some((issue) => issue.severity === "warning"))
  )
}

function copyRevision(
  revision: ProposalRenderRevision,
): ProposalRenderRevision {
  return { ...revision, entryPaths: [...revision.entryPaths] }
}

function errorKind(status: number, code?: string): ProposalLayoutError {
  if (status === 401 || status === 403) return "permission"
  if (
    [
      "WORKSPACE_BUSY",
      "RUNTIME_BUSY",
      "RUN_IN_PROGRESS",
      "CONFIGURATION_IN_PROGRESS",
    ].includes(code ?? "")
  )
    return "busy"
  if (
    [
      "MODEL_BINDING_CHANGED",
      "MODEL_NOT_CONFIGURED",
      "MODEL_UNAVAILABLE",
    ].includes(code ?? "")
  )
    return "model"
  if (status === 409) return "conflict"
  return status >= 500 ? "network" : "failed"
}

function intentKey(workspaceId: string) {
  return `paper-layout-attempt:${encodeURIComponent(workspaceId)}`
}

function readIntent(workspaceId: string): Intent | null {
  const live = intents.get(workspaceId)
  if (live) return live
  try {
    const value = JSON.parse(
      sessionStorage.getItem(intentKey(workspaceId)) ?? "null",
    )
    return typeof value?.fingerprint === "string" &&
      typeof value.jobId === "string" &&
      (value.adaptation === undefined ||
        value.adaptation === "model" ||
        value.adaptation === "template") &&
      /^[a-f\d-]{36}$/i.test(value.jobId)
      ? value
      : null
  } catch {
    return null
  }
}

function saveIntent(workspaceId: string, value: Intent | null) {
  if (value) intents.set(workspaceId, value)
  else intents.delete(workspaceId)
  try {
    if (value)
      sessionStorage.setItem(intentKey(workspaceId), JSON.stringify(value))
    else sessionStorage.removeItem(intentKey(workspaceId))
  } catch {
    // Live retry identity remains usable when browser storage is unavailable.
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T | null> {
  const response = await authFetch(
    `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/${path}`,
    init,
  )
  if (response.status === 404 && (!init?.method || init.method === "GET"))
    return null
  if (!response.ok) {
    let code: string | undefined
    try {
      const value = await response.json()
      if (typeof value?.detail?.code === "string") code = value.detail.code
      else if (typeof value?.code === "string") code = value.code
    } catch {
      /* HTTP status remains the recovery signal. */
    }
    throw new LayoutRequestError(
      response.status,
      errorKind(response.status, code),
    )
  }
  return response.json()
}

function pause(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(new DOMException("Aborted", "AbortError"))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    }, milliseconds)
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}

/** Observe an owned layout job; only explicit commands can create or cancel work. */
export function useProposalLayout({
  workspaceId,
  revision,
  enabled,
}: {
  workspaceId: string
  revision: ProposalRenderRevision | null
  enabled: boolean
}) {
  const client = useQueryClient()
  const scope = revisionKey(revision)
  const current = useRef({ workspaceId, revision, enabled })
  current.current = { workspaceId, revision, enabled }
  const mounted = useRef(true)
  const target = useRef<ProposalRenderRevision | null>(revision)
  const transition = useRef<{
    origin: string
    target: ProposalRenderRevision
  } | null>(null)
  const [job, setJob] = useState<LayoutJob | null>(null)
  const observed = useRef<LayoutJob | null>(null)
  const [retained, setRetained] = useState<{
    workspaceId: string
    job: LayoutJob
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [readError, setReadError] = useState<ProposalLayoutError | null>(null)
  const [connectionError, setConnectionError] = useState(false)
  const [commandError, setCommandError] = useState<ProposalLayoutError | null>(
    null,
  )
  const [connectionEpoch, setConnectionEpoch] = useState(0)
  const readGeneration = useRef(0)
  const readController = useRef<AbortController | null>(null)
  const commandControllers = useRef(new Set<AbortController>())
  const creating = useRef<{
    workspaceId: string
    fingerprint: string
    adaptation: LayoutAdaptation
    promise: Promise<LayoutJob | null>
  } | null>(null)
  const streamGeneration = useRef(0)
  const deciding = useRef(new Set<string>())

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      readController.current?.abort()
      for (const controller of commandControllers.current) controller.abort()
    }
  }, [])

  const accept = useCallback(
    (value: LayoutJob, expectedId?: string) => {
      const active = current.current
      if (
        !mounted.current ||
        !active.enabled ||
        (expectedId && value.id !== expectedId)
      )
        return false
      const allowedRevision =
        transition.current &&
        revisionKey(active.revision) === transition.current.origin
          ? transition.current.target
          : active.revision
      if (
        !matches(value, active.workspaceId, allowedRevision) ||
        typeof value.version !== "number" ||
        !Number.isSafeInteger(value.version) ||
        value.version < 1 ||
        (!activeStates.has(value.state) && !terminalStates.has(value.state))
      )
        return false
      const intent = readIntent(active.workspaceId)
      if (
        intent?.jobId === value.id &&
        intent.fingerprint === revisionKey(allowedRevision) &&
        (intent.adaptation ?? "model") === (value.adaptation ?? "model")
      )
        saveIntent(active.workspaceId, null)
      const previous = observed.current
      if (
        previous?.id === value.id &&
        (value.version <= (previous.version ?? 0) ||
          (terminalStates.has(previous.state) && activeStates.has(value.state)))
      )
        return false
      observed.current = value
      setJob(value)
      if (
        value.confirmed === true &&
        value.result?.confirmed === true &&
        value.result.confirmation_required === true &&
        checkedResult(value, allowedRevision)
      ) {
        client.setQueryData(
          proposalRenderKey(active.workspaceId, {
            sourceVersionId: value.source_version_id,
            sourceHash: value.source_hash,
            entryPaths: [...value.entry_paths],
          }),
          value.result,
        )
      }
      if (terminalStates.has(value.state)) setCancelling(false)
      if (value.result?.status === "ready")
        setRetained({ workspaceId: active.workspaceId, job: value })
      return true
    },
    [client],
  )

  const refresh = useCallback(async () => {
    const active = current.current
    if (!active.enabled || !active.revision?.sourceVersionId) return
    const generation = ++readGeneration.current
    readController.current?.abort()
    const controller = new AbortController()
    readController.current = controller
    const expected = copyRevision(active.revision)
    setLoading(true)
    try {
      const query = new URLSearchParams()
      for (const entry of expected.entryPaths)
        query.append("entry_paths", entry)
      const value = await request<LayoutJob>(
        `source-versions/${encodeURIComponent(expected.sourceVersionId)}/layout-job?${query}`,
        { signal: controller.signal },
      )
      if (
        !mounted.current ||
        controller.signal.aborted ||
        generation !== readGeneration.current ||
        active.workspaceId !== current.current.workspaceId
      )
        return
      if (value) accept(value)
      else if (
        !observed.current ||
        !matches(observed.current, active.workspaceId, expected)
      ) {
        observed.current = null
        setJob(null)
      }
      setReadError(null)
    } catch (cause) {
      if (
        !controller.signal.aborted &&
        generation === readGeneration.current &&
        mounted.current
      )
        setReadError(
          cause instanceof LayoutRequestError ? cause.kind : "network",
        )
    } finally {
      if (
        !controller.signal.aborted &&
        generation === readGeneration.current &&
        mounted.current
      )
        setLoading(false)
    }
  }, [accept])

  useEffect(() => {
    const pending = transition.current
    if (
      !pending ||
      revisionKey(pending.target) === scope ||
      pending.origin !== scope
    )
      transition.current = null
    target.current = transition.current?.target ?? current.current.revision
    const existing = observed.current
    if (existing && !matches(existing, workspaceId, target.current)) {
      observed.current = null
      setJob(null)
    }
    setCommandError(null)
    setConnectionError(false)
    setStarting(Boolean(creating.current?.workspaceId === workspaceId))
    setCancelling(false)
    setConfirming(false)
    setLoading(false)
    void refresh()
    return () => {
      readController.current?.abort()
      readGeneration.current++
    }
  }, [workspaceId, scope, enabled, refresh])

  const observingId = job?.id
  const observingActive = Boolean(job && activeStates.has(job.state))
  useEffect(() => {
    if (!enabled || !observingId || !observingActive) return
    const controller = new AbortController()
    const expectedWorkspace = workspaceId
    const generation = ++streamGeneration.current
    const relevant = () =>
      !controller.signal.aborted &&
      generation === streamGeneration.current &&
      expectedWorkspace === current.current.workspaceId &&
      observed.current?.id === observingId
    const run = async () => {
      for (
        let attempt = 0;
        attempt < 4 && !controller.signal.aborted;
        attempt++
      ) {
        try {
          if (attempt)
            await pause([0, 250, 750, 1500][attempt], controller.signal)
          const snapshot = await request<LayoutJob>(
            `layout-jobs/${encodeURIComponent(observingId)}`,
            { signal: controller.signal },
          )
          if (!relevant()) return
          if (snapshot) accept(snapshot, observingId)
          if (
            observed.current?.id !== observingId ||
            !activeStates.has(observed.current.state)
          ) {
            setConnectionError(false)
            return
          }
          const response = await authFetch(
            `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/layout-jobs/${encodeURIComponent(observingId)}/events`,
            {
              signal: controller.signal,
              headers: {
                Accept: "text/event-stream",
                "Last-Event-ID": String(observed.current.version),
              },
            },
          )
          if (
            !response.ok ||
            !response.body ||
            !response.headers.get("content-type")?.includes("text/event-stream")
          )
            throw new Error("Stream unavailable")
          setConnectionError(false)
          await readAgentEventStream(
            response.body,
            (frame) => {
              if (relevant() && frame.event === "layout")
                accept(JSON.parse(frame.data) as LayoutJob, observingId)
            },
            controller.signal,
          )
          if (
            controller.signal.aborted ||
            observed.current?.id !== observingId ||
            !activeStates.has(observed.current.state)
          )
            return
        } catch {
          if (!relevant()) return
        }
      }
      if (relevant()) setConnectionError(true)
    }
    void run()
    return () => controller.abort()
  }, [
    workspaceId,
    enabled,
    observingId,
    observingActive,
    connectionEpoch,
    accept,
  ])

  const start = useCallback(
    (
      prepared: ProposalRenderRevision,
      adaptation: LayoutAdaptation = "model",
    ): Promise<LayoutJob | null> => {
      const active = current.current
      if (
        !mounted.current ||
        !active.enabled ||
        !prepared.sourceVersionId ||
        !prepared.sourceHash ||
        !prepared.entryPaths.length
      )
        return Promise.resolve(null)
      const frozen = copyRevision(prepared)
      const fingerprint = revisionKey(frozen)
      if (creating.current?.workspaceId === active.workspaceId)
        return creating.current.fingerprint === fingerprint &&
          creating.current.adaptation === adaptation
          ? creating.current.promise
          : Promise.resolve(null)
      let intent = readIntent(active.workspaceId)
      if (
        intent?.fingerprint !== fingerprint ||
        (intent.adaptation ?? "model") !== adaptation ||
        (observed.current?.id === intent.jobId &&
          terminalStates.has(observed.current.state))
      )
        intent = { fingerprint, jobId: crypto.randomUUID(), adaptation }
      saveIntent(active.workspaceId, intent)
      const expectedWorkspace = active.workspaceId
      const expectedId = intent.jobId
      const origin = revisionKey(active.revision)
      const controller = new AbortController()
      const relevant = () =>
        mounted.current &&
        !controller.signal.aborted &&
        expectedWorkspace === current.current.workspaceId &&
        (revisionKey(current.current.revision) === fingerprint ||
          (transition.current?.origin === origin &&
            revisionKey(transition.current.target) === fingerprint))
      commandControllers.current.add(controller)
      transition.current = {
        origin: revisionKey(active.revision),
        target: frozen,
      }
      target.current = frozen
      readGeneration.current++
      streamGeneration.current++
      readController.current?.abort()
      observed.current = null
      setJob(null)
      setStarting(true)
      setLoading(false)
      setCommandError(null)
      const run = async (): Promise<LayoutJob | null> => {
        try {
          const value = await request<LayoutJob>(
            `source-versions/${encodeURIComponent(frozen.sourceVersionId)}/layout-jobs`,
            {
              method: "POST",
              signal: controller.signal,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                job_id: expectedId,
                expected_source_hash: frozen.sourceHash,
                entry_paths: frozen.entryPaths,
                adaptation,
              }),
            },
          )
          if (!relevant()) return null
          if (
            !value ||
            !matches(value, expectedWorkspace, frozen) ||
            (value.adaptation ?? "model") !== adaptation
          )
            throw new LayoutRequestError(409, "conflict")
          if (!accept(value)) return null
          return value
        } catch (cause) {
          if (!relevant()) return null
          if (!(cause instanceof LayoutRequestError) || cause.status >= 500) {
            try {
              const recovered = await request<LayoutJob>(
                `layout-jobs/${encodeURIComponent(expectedId)}`,
                { signal: controller.signal },
              )
              if (
                recovered &&
                matches(recovered, expectedWorkspace, frozen) &&
                (recovered.adaptation ?? "model") === adaptation &&
                !controller.signal.aborted &&
                expectedWorkspace === current.current.workspaceId
              ) {
                if (!accept(recovered, expectedId)) return null
                return recovered
              }
            } catch {
              /* An uncertain create keeps its exact identity for explicit retry. */
            }
          }
          setCommandError(
            cause instanceof LayoutRequestError ? cause.kind : "network",
          )
          if (cause instanceof LayoutRequestError && cause.status === 409)
            void client.invalidateQueries({
              queryKey: paperWorkspaceKeys.detail(expectedWorkspace),
            })
          throw cause
        } finally {
          commandControllers.current.delete(controller)
          if (creating.current?.workspaceId === expectedWorkspace)
            creating.current = null
          if (
            mounted.current &&
            expectedWorkspace === current.current.workspaceId
          )
            setStarting(false)
        }
      }
      const promise = run()
      creating.current = {
        workspaceId: expectedWorkspace,
        fingerprint,
        adaptation,
        promise,
      }
      return promise
    },
    [accept, client],
  )

  const isCurrent = Boolean(job && matches(job, workspaceId, revision))
  const checked = Boolean(job && checkedResult(job, revision))
  const canConfirm = isCurrent && checked
  const warningsRequired = Boolean(job && requiresWarnings(job))
  const decide = useCallback(
    async (action: "cancel" | "confirm", acknowledgeWarnings = false) => {
      const value = observed.current
      const active = current.current
      if (!value || !matches(value, active.workspaceId, active.revision))
        return null
      if (action === "cancel" && !activeStates.has(value.state)) return null
      if (
        action === "confirm" &&
        (!checkedResult(value, active.revision) ||
          (requiresWarnings(value) && !acknowledgeWarnings))
      )
        return null
      const key = `${value.id}:${action}`
      if (deciding.current.has(key)) return null
      deciding.current.add(key)
      const controller = new AbortController()
      commandControllers.current.add(controller)
      const expectedWorkspace = active.workspaceId
      if (action === "cancel") setCancelling(true)
      else setConfirming(true)
      setCommandError(null)
      let acknowledged = false
      try {
        const result = await request<LayoutJob>(
          `layout-jobs/${encodeURIComponent(value.id)}/${action}`,
          {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            ...(action === "confirm"
              ? {
                  body: JSON.stringify({
                    expected_source_hash: value.source_hash,
                    build_id: value.result!.build_id,
                    acknowledge_warnings: acknowledgeWarnings,
                  }),
                }
              : {}),
          },
        )
        if (
          controller.signal.aborted ||
          expectedWorkspace !== current.current.workspaceId
        )
          return null
        if (result) accept(result, value.id)
        acknowledged = Boolean(result)
        return result
      } catch (cause) {
        if (
          !controller.signal.aborted &&
          mounted.current &&
          expectedWorkspace === current.current.workspaceId
        ) {
          setCommandError(
            cause instanceof LayoutRequestError ? cause.kind : "network",
          )
          if (cause instanceof LayoutRequestError && cause.status === 409)
            void client.invalidateQueries({
              queryKey: paperWorkspaceKeys.detail(expectedWorkspace),
            })
        }
        throw cause
      } finally {
        deciding.current.delete(key)
        commandControllers.current.delete(controller)
        if (
          mounted.current &&
          expectedWorkspace === current.current.workspaceId
        ) {
          if (action === "cancel" && !acknowledged) setCancelling(false)
          else setConfirming(false)
        }
      }
    },
    [accept, client],
  )

  return {
    job,
    loading,
    starting,
    cancelling,
    confirming,
    pending: starting || Boolean(job && activeStates.has(job.state)),
    isCurrent,
    canConfirm,
    warningsRequired,
    canExport: canConfirm && job?.confirmed === true,
    previousJob: retained?.workspaceId === workspaceId ? retained.job : null,
    readError,
    connectionError,
    commandError,
    start,
    cancel: () => decide("cancel"),
    confirm: (acknowledgeWarnings = false) =>
      decide("confirm", acknowledgeWarnings),
    refresh,
    reconnect: () => setConnectionEpoch((value) => value + 1),
  }
}

export type ProposalLayoutController = ReturnType<typeof useProposalLayout>
