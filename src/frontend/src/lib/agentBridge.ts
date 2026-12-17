import {
  type AgentErrorDetail,
  type AgentInteractionAnswer,
  type AgentInteractionPayload,
  type AgentRuntimeStatus,
  type AgentTurnResponse,
  type AgentSnapshot as ApiAgentSnapshot,
  Llm4AdAgentBridgeService,
  OpenAPI,
} from "../client"
import { AgentRuntimeStatusSchema } from "../client/schemas.gen"
import { authFetch } from "../utils/auth"

export interface AgentMessage extends Record<string, unknown> {
  id: string
  role: string
  ordinal?: number
  content?: unknown
  kind?: string
  turn_id?: string
  native_message_id?: string
  tool_use_id?: string
  tool_name?: string
  input?: unknown
  status?: string
  parent_tool_use_id?: string | null
  agent_id?: string
  task_id?: string
  task_type?: string
  interaction?: AgentInteractionPayload | null
  created_at?: string
  timestamp?: string
  error_detail?: AgentErrorDetail | null
  replayedError?: boolean
}

export interface AgentActiveTurn {
  turn_id: string
  state: string
  started_at?: string
}

export interface AgentInteraction extends Record<string, unknown> {
  id: string
  tool_name: string
  input: Record<string, unknown>
  tool_use_id?: string
  turn_id?: string
  state?: AgentInteractionPayload["state"]
  answer?: AgentInteractionAnswer | null
  parent_tool_use_id?: string | null
  agent_id?: string
}

interface AgentEventMetadata {
  seq: number
  session_id: string
  turn_id: string
  timestamp: string
  ordinal?: number
}

export type AgentEvent = AgentEventMetadata &
  (
    | { type: "message"; message: AgentMessage }
    | {
        type: "text_delta" | "thinking_delta"
        message_id: string
        text: string
        status?: string
        parent_tool_use_id?: string | null
        agent_id?: string
      }
    | {
        type: "tool_start" | "tool_end"
        tool_use_id: string
        tool_name?: string
        input?: unknown
        content?: unknown
        status?: string
        parent_tool_use_id?: string | null
        agent_id?: string
      }
    | { type: "turn_started"; state: string }
    | { type: "turn_cancelling" }
    | { type: "runtime_status"; runtime_status: AgentRuntimeStatus }
    | {
        type: "turn_finished"
        state: string
        withdrawn: boolean
        withdrawn_text?: string
        error?: string
        error_detail?: AgentErrorDetail | null
        error_message_ids?: string[]
      }
    | { type: "interaction"; interaction: AgentInteraction }
    | {
        type: "interaction_answered"
        interaction_id: string
        interaction?: AgentInteraction
      }
    | { type: "user_anchor"; native_message_id: string }
    | {
        type: "agent_status"
        task_id?: string | null
        status?: string
        description?: string
        task_type?: string
        tool_use_id?: string
        parent_tool_use_id?: string | null
        agent_id?: string
      }
    | { type: "history_reset"; history_revision?: number }
    | ({ type: "research" | "artifact_changed" } & Record<string, unknown>)
  )

export type AgentAcceptance = AgentTurnResponse
export type AgentAnswer = AgentInteractionAnswer
export interface AgentSendOptions {
  turnId?: string
  replaceMessageId?: string
  expectedHistoryRevision?: number
  readonly layoutSourceVersionId?: string
}

export interface AgentSnapshot {
  session_id: string
  messages: AgentMessage[]
  active_turn: AgentActiveTurn | null
  runtime_status?: AgentRuntimeStatus | null
  interactions: AgentInteraction[]
  cursor: number
  history_revision?: number
  has_more: boolean
  before: number | null
  legacy_draft?: string | null
}

export interface AgentBridgeState {
  sessionId: string
  messages: AgentMessage[]
  activeTurn: AgentActiveTurn | null
  runtimeStatus: AgentRuntimeStatus | null
  interactions: AgentInteraction[]
  cursor: number | null
  hasMore: boolean
  before: number | null
  connected: boolean
  loading: boolean
  loadingOlder: boolean
  error: string | null
  historyError: string | null
  historyStatus?: number
  connectionError: string | null
  connectionStatus?: number
  resumingStream?: boolean
  commandError: string | null
  historyRevision: number
  historyVersion: number
  legacyDraft: string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isCursor = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const isOrdinal = (value: unknown): value is number =>
  isCursor(value) && value > 0
const isMessage = (value: unknown): value is AgentMessage =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.role === "string" &&
  (value.ordinal === undefined || isOrdinal(value.ordinal))
const isInteraction = (value: unknown): value is AgentInteraction =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.tool_name === "string" &&
  isRecord(value.input)

const runtimePhases = new Set<AgentRuntimeStatus["phase"]>(
  AgentRuntimeStatusSchema.properties.phase.enum,
)

/** Project verified current activity without exposing raw SDK system data. */
function parseRuntimeStatus(value: unknown): AgentRuntimeStatus | null {
  if (
    !isRecord(value) ||
    typeof value.turn_id !== "string" ||
    typeof value.phase !== "string" ||
    !runtimePhases.has(value.phase as AgentRuntimeStatus["phase"]) ||
    (value.source !== "runtime" && value.source !== "sdk") ||
    typeof value.updated_at !== "string"
  )
    return null
  const status: AgentRuntimeStatus = {
    turn_id: value.turn_id,
    phase: value.phase as AgentRuntimeStatus["phase"],
    source: value.source as AgentRuntimeStatus["source"],
    updated_at: value.updated_at,
  }
  for (const field of [
    "retry_attempt",
    "max_retries",
    "http_status",
  ] as const) {
    const number = value[field]
    if (
      typeof number === "number" &&
      Number.isSafeInteger(number) &&
      number >=
        (field === "retry_attempt" ? 1 : field === "http_status" ? 100 : 0) &&
      (field !== "http_status" || number <= 599)
    )
      status[field] = number
  }
  if (
    typeof value.retry_delay_ms === "number" &&
    Number.isFinite(value.retry_delay_ms) &&
    value.retry_delay_ms >= 0
  )
    status.retry_delay_ms = value.retry_delay_ms
  if (typeof value.tool_name === "string") status.tool_name = value.tool_name
  return status
}

/** Read the public envelope while retaining all structured message fields. */
export function parseAgentSnapshot(value: unknown): AgentSnapshot {
  if (
    !isRecord(value) ||
    typeof value.session_id !== "string" ||
    !isCursor(value.cursor) ||
    (value.history_revision !== undefined &&
      !isCursor(value.history_revision)) ||
    !Array.isArray(value.messages) ||
    !value.messages.every(isMessage) ||
    (value.interactions !== undefined &&
      (!Array.isArray(value.interactions) ||
        !value.interactions.every(isInteraction))) ||
    (value.active_turn != null &&
      (!isRecord(value.active_turn) ||
        typeof value.active_turn.turn_id !== "string" ||
        typeof value.active_turn.state !== "string")) ||
    (value.before != null && (!isCursor(value.before) || value.before < 1)) ||
    (value.legacy_draft != null && typeof value.legacy_draft !== "string")
  ) {
    throw new Error("Invalid agent history response")
  }
  const activeTurn = (value.active_turn ?? null) as AgentActiveTurn | null
  const runtimeStatus = parseRuntimeStatus(value.runtime_status)
  return {
    session_id: value.session_id,
    messages: value.messages,
    active_turn: activeTurn,
    runtime_status:
      activeTurn !== null &&
      ["accepted", "running"].includes(activeTurn.state) &&
      activeTurn?.turn_id === runtimeStatus?.turn_id
        ? runtimeStatus
        : null,
    interactions: ((value.interactions ?? []) as AgentInteraction[]).map(
      (interaction) => ({
        ...interaction,
        turn_id: interaction.turn_id ?? activeTurn?.turn_id,
      }),
    ),
    cursor: value.cursor,
    history_revision: value.history_revision ?? 0,
    has_more: value.has_more === true,
    before: (value.before ?? null) as number | null,
    legacy_draft:
      typeof value.legacy_draft === "string" ? value.legacy_draft : null,
  }
}

/** Ignore private and future event types without narrowing their raw payloads. */
export function parseAgentEvent(value: unknown): AgentEvent | null {
  if (
    !isRecord(value) ||
    !isCursor(value.seq) ||
    typeof value.session_id !== "string" ||
    typeof value.turn_id !== "string" ||
    typeof value.timestamp !== "string" ||
    (value.ordinal !== undefined && !isOrdinal(value.ordinal))
  ) {
    throw new Error("Invalid agent event response")
  }
  let valid = false
  switch (value.type) {
    case "message":
      valid = isMessage(value.message)
      break
    case "text_delta":
    case "thinking_delta":
      valid =
        typeof value.message_id === "string" && typeof value.text === "string"
      break
    case "tool_start":
    case "tool_end":
      valid = typeof value.tool_use_id === "string"
      break
    case "turn_started":
      valid = typeof value.state === "string"
      break
    case "runtime_status": {
      const status = parseRuntimeStatus(value.runtime_status)
      if (!status || status.turn_id !== value.turn_id) return null
      return {
        type: "runtime_status",
        seq: value.seq,
        session_id: value.session_id,
        turn_id: value.turn_id,
        timestamp: value.timestamp,
        runtime_status: status,
      }
    }
    case "turn_finished":
      valid =
        typeof value.state === "string" &&
        typeof value.withdrawn === "boolean" &&
        (value.error_message_ids === undefined ||
          (Array.isArray(value.error_message_ids) &&
            value.error_message_ids.every((id) => typeof id === "string")))
      break
    case "interaction":
      valid = isInteraction(value.interaction)
      break
    case "interaction_answered":
      valid = typeof value.interaction_id === "string"
      break
    case "user_anchor":
      valid = typeof value.native_message_id === "string"
      break
    case "turn_cancelling":
    case "agent_status":
    case "research":
    case "artifact_changed":
      valid = true
      break
    case "history_reset":
      valid =
        value.history_revision === undefined || isCursor(value.history_revision)
      break
    default:
      return null
  }
  if (!valid) throw new Error("Invalid agent event response")
  return value as AgentEvent
}

export function initialAgentBridgeState(sessionId: string): AgentBridgeState {
  return {
    sessionId,
    messages: [],
    activeTurn: null,
    runtimeStatus: null,
    interactions: [],
    cursor: null,
    hasMore: false,
    before: null,
    connected: false,
    loading: true,
    loadingOlder: false,
    error: null,
    historyError: null,
    connectionError: null,
    commandError: null,
    historyRevision: 0,
    historyVersion: 0,
    legacyDraft: null,
  }
}

function upsert<T extends { id: string }>(rows: T[], row: T): T[] {
  const index = rows.findIndex((item) => item.id === row.id)
  return index < 0
    ? [...rows, row]
    : rows.map((item, position) =>
        position === index ? { ...item, ...row } : item,
      )
}

function orderMessages(messages: AgentMessage[]): AgentMessage[] {
  const positioned = messages.filter((message) => isOrdinal(message.ordinal))
  const unpositioned = messages.filter((message) => !isOrdinal(message.ordinal))
  return [
    ...positioned.sort((a, b) => (a.ordinal as number) - (b.ordinal as number)),
    ...unpositioned,
  ]
}

function eventMessageId(event: AgentEvent): string | null {
  switch (event.type) {
    case "message":
      return event.message.id
    case "text_delta":
    case "thinking_delta":
      return event.message_id
    case "tool_start":
    case "tool_end":
      return event.tool_use_id
    case "user_anchor":
      return event.turn_id
    case "agent_status":
      return event.task_id ? `agent:${event.task_id}` : null
    default:
      return null
  }
}

function settleMessages(
  messages: AgentMessage[],
  event: Extract<AgentEvent, { type: "turn_finished" }>,
): AgentMessage[] {
  const errorIds = new Set(event.error_message_ids ?? [])
  return messages
    .filter(
      (message) =>
        message.turn_id !== event.turn_id ||
        (!event.withdrawn && !errorIds.has(message.id)),
    )
    .map((message) =>
      message.turn_id === event.turn_id && message.status === "running"
        ? {
            ...message,
            status:
              event.state === "cancelled"
                ? "interrupted"
                : event.state === "failed"
                  ? "failed"
                  : "completed",
          }
        : message,
    )
}

/** Apply durable events once by sequence and merge rows only by exact ID. */
export function reduceAgentEvent(
  state: AgentBridgeState,
  event: AgentEvent,
): AgentBridgeState {
  if (
    event.session_id !== state.sessionId ||
    (state.cursor !== null && event.seq <= state.cursor)
  ) {
    return state
  }
  let next = { ...state, cursor: event.seq }
  const put = (message: AgentMessage) => {
    next.messages = upsert(next.messages, {
      ...message,
      ...(event.ordinal !== undefined ? { ordinal: event.ordinal } : {}),
      turn_id: event.turn_id,
    })
  }
  switch (event.type) {
    case "message":
      put(event.message)
      break
    case "text_delta":
    case "thinking_delta": {
      const previous = next.messages.find((row) => row.id === event.message_id)
      put({
        id: event.message_id,
        role: "assistant",
        kind: event.type === "thinking_delta" ? "thinking" : "text",
        ...previous,
        content:
          (typeof previous?.content === "string" ? previous.content : "") +
          event.text,
        ...(event.parent_tool_use_id !== undefined
          ? { parent_tool_use_id: event.parent_tool_use_id }
          : {}),
        ...(event.agent_id ? { agent_id: event.agent_id } : {}),
        ...(typeof event.status === "string" ? { status: event.status } : {}),
      })
      break
    }
    case "tool_start":
    case "tool_end": {
      const previous = next.messages.find(
        (message) => message.id === event.tool_use_id,
      )
      const {
        seq: _seq,
        session_id: _sessionId,
        type: _type,
        ...fields
      } = event
      put({
        ...fields,
        id: event.tool_use_id,
        role: "assistant",
        kind: "tool",
        status:
          event.type === "tool_start"
            ? previous?.status && previous.status !== "running"
              ? previous.status
              : (event.status ?? "running")
            : (event.status ?? "completed"),
      })
      break
    }
    case "user_anchor":
      next.messages = next.messages.map((message) =>
        message.id === event.turn_id && message.role === "user"
          ? {
              ...message,
              native_message_id: event.native_message_id,
              ...(event.ordinal !== undefined
                ? { ordinal: event.ordinal }
                : {}),
            }
          : message,
      )
      break
    case "agent_status":
      if (event.task_id) {
        const previous = next.messages.find(
          (message) => message.id === `agent:${event.task_id}`,
        )
        put({
          ...previous,
          id: `agent:${event.task_id}`,
          role: "assistant",
          kind: "agent",
          content: event.description || previous?.content || "",
          status: event.status ?? "running",
          task_id: event.task_id,
          ...(event.task_type ? { task_type: event.task_type } : {}),
          ...(event.tool_use_id ? { tool_use_id: event.tool_use_id } : {}),
          ...(event.parent_tool_use_id !== undefined
            ? { parent_tool_use_id: event.parent_tool_use_id }
            : {}),
          ...(event.agent_id ? { agent_id: event.agent_id } : {}),
        })
      }
      break
    case "turn_started":
      next.legacyDraft = null
      next.runtimeStatus = null
      next.activeTurn = {
        turn_id: event.turn_id,
        state: event.state,
        started_at: event.timestamp,
      }
      break
    case "runtime_status":
      if (
        next.activeTurn?.turn_id === event.turn_id &&
        ["accepted", "running"].includes(next.activeTurn.state)
      )
        next.runtimeStatus = event.runtime_status
      break
    case "turn_cancelling":
      if (next.activeTurn?.turn_id === event.turn_id) {
        next.activeTurn = { ...next.activeTurn, state: "cancelling" }
        next.runtimeStatus = null
      }
      next.interactions = next.interactions.filter(
        (interaction) =>
          interaction.turn_id !== event.turn_id &&
          !(next.activeTurn?.turn_id === event.turn_id && !interaction.turn_id),
      )
      break
    case "turn_finished": {
      const ownsActive = next.activeTurn?.turn_id === event.turn_id
      if (ownsActive) {
        next.activeTurn = null
        next.runtimeStatus = null
      }
      next.interactions = next.interactions.filter(
        (interaction) =>
          interaction.turn_id !== event.turn_id &&
          !(ownsActive && !interaction.turn_id),
      )
      next.messages = settleMessages(next.messages, event)
      if (
        (event.error || event.error_detail) &&
        event.state === "failed" &&
        !event.withdrawn
      ) {
        put({
          id: `${event.turn_id}:error`,
          role: "assistant",
          kind: "error",
          content: event.error ?? event.error_detail?.technical_detail ?? "",
          ...(event.error_detail
            ? {
                error_detail: event.error_detail,
                created_at: event.error_detail.occurred_at ?? event.timestamp,
              }
            : {}),
        })
      }
      break
    }
    case "interaction":
      next.interactions = upsert(next.interactions, {
        ...event.interaction,
        turn_id: event.turn_id,
      })
      break
    case "interaction_answered":
      next.interactions = next.interactions.filter(
        (interaction) => interaction.id !== event.interaction_id,
      )
      break
    case "history_reset":
      next = {
        ...next,
        messages: [],
        loading: true,
        interactions: [],
        activeTurn: null,
        runtimeStatus: null,
        hasMore: false,
        before: null,
        historyVersion: next.historyVersion + 1,
        historyRevision: event.history_revision ?? next.historyRevision,
      }
      break
  }
  if (
    [
      "message",
      "text_delta",
      "thinking_delta",
      "tool_start",
      "tool_end",
      "agent_status",
      "interaction",
    ].includes(event.type) &&
    next.activeTurn?.turn_id === event.turn_id &&
    next.activeTurn.state !== "cancelling"
  ) {
    next.activeTurn = { ...next.activeTurn, state: "running" }
  }
  next.messages = orderMessages(next.messages)
  return next
}

export interface AgentSseFrame {
  event: string
  data: string
  id: string
}

/** Parse SSE lines across arbitrary chunks, including split CRLF pairs. */
export function createAgentSseParser(onFrame: (frame: AgentSseFrame) => void) {
  let line = ""
  let skipLf = false
  let first = true
  let data: string[] = []
  let event = ""
  let id = ""
  const acceptLine = () => {
    if (!line) {
      if (data.length)
        onFrame({ event: event || "message", data: data.join("\n"), id })
      data = []
      event = ""
      return
    }
    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    const raw = colon < 0 ? "" : line.slice(colon + 1)
    const value = raw.startsWith(" ") ? raw.slice(1) : raw
    if (field === "data") data.push(value)
    if (field === "event") event = value
    if (field === "id" && !value.includes("\0")) id = value
  }
  return {
    push(chunk: string) {
      for (const character of chunk) {
        if (first) {
          first = false
          if (character === "\uFEFF") continue
        }
        if (skipLf && character === "\n") {
          skipLf = false
          continue
        }
        skipLf = character === "\r"
        if (character === "\r" || character === "\n") {
          acceptLine()
          line = ""
        } else {
          line += character
        }
      }
    },
  }
}

/** Decode UTF-8 incrementally; EOF never dispatches an unfinished event. */
export async function readAgentEventStream(
  stream: ReadableStream<Uint8Array>,
  onFrame: (frame: AgentSseFrame) => void,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const parser = createAgentSseParser(onFrame)
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (signal.aborted) break
      if (done) {
        parser.push(decoder.decode())
        break
      }
      parser.push(decoder.decode(value, { stream: true }))
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export interface AgentBridgeScope {
  workspaceId: string
  sessionId: string
}

type AgentRequest<T> = PromiseLike<T> & { cancel?: () => void }

export interface AgentBridgeTransport {
  messages(
    scope: AgentBridgeScope,
    before?: number,
  ): AgentRequest<ApiAgentSnapshot>
  events(
    scope: AgentBridgeScope,
    after: number | null,
    signal: AbortSignal,
  ): Promise<Response>
  send(
    scope: AgentBridgeScope,
    text: string,
    options: Required<Pick<AgentSendOptions, "turnId">> & AgentSendOptions,
  ): AgentRequest<AgentAcceptance>
  cancel(
    scope: AgentBridgeScope,
    turnId: string,
  ): AgentRequest<Record<string, unknown>>
  answer(
    scope: AgentBridgeScope,
    id: string,
    answer: AgentAnswer,
  ): AgentRequest<Record<string, unknown>>
}

export function agentEventsUrl(
  scope: AgentBridgeScope,
  after: number | null,
): string {
  const query = new URLSearchParams({ session_id: scope.sessionId })
  if (after !== null) query.set("after", String(after))
  return `${OpenAPI.BASE}/api/v1/llm4ad/papers/workspaces/${encodeURIComponent(scope.workspaceId)}/agent/events?${query}`
}

const transport: AgentBridgeTransport = {
  messages: (scope, before) =>
    Llm4AdAgentBridgeService.getAgentMessages({ ...scope, before }),
  events: (scope, after, signal) =>
    authFetch(agentEventsUrl(scope, after), {
      signal,
      headers: { Accept: "text/event-stream" },
      cache: "no-store",
    }),
  send: (scope, text, options) =>
    Llm4AdAgentBridgeService.sendAgentTurn({
      ...scope,
      requestBody: {
        text,
        turn_id: options.turnId,
        ...(options.replaceMessageId
          ? { replace_message_id: options.replaceMessageId }
          : {}),
        ...(options.expectedHistoryRevision !== undefined
          ? { expected_history_revision: options.expectedHistoryRevision }
          : {}),
        ...(options.layoutSourceVersionId !== undefined
          ? { layout_source_version_id: options.layoutSourceVersionId }
          : {}),
      },
    }),
  cancel: (scope, turnId) =>
    Llm4AdAgentBridgeService.cancelAgentTurn({
      ...scope,
      requestBody: { turn_id: turnId },
    }),
  answer: (scope, interactionId, requestBody) =>
    Llm4AdAgentBridgeService.answerAgentInteraction({
      ...scope,
      interactionId,
      requestBody,
    }),
}

/** Keep snapshot provenance in the view without modifying parsed or persisted records. */
function historyRows(snapshot: AgentSnapshot): AgentMessage[] {
  return snapshot.messages.map((message) =>
    message.kind === "error" &&
    (!snapshot.active_turn || message.turn_id !== snapshot.active_turn.turn_id)
      ? { ...message, replayedError: true }
      : message,
  )
}

function errorText(error: unknown): string {
  if (
    isRecord(error) &&
    isRecord(error.body) &&
    typeof error.body.detail === "string"
  ) {
    return error.body.detail
  }
  return error instanceof Error ? error.message : "The agent request failed"
}

export interface AgentBridgeCallbacks {
  onEvent?: (event: AgentEvent) => void
  onWithdraw?: (turnId: string, text: string) => void
}

interface HistoryCoverage {
  first: number
  last: number
  before: number | null
  hasMore: boolean
}

function mergeCoverage(
  ranges: HistoryCoverage[],
  range: HistoryCoverage,
): HistoryCoverage[] {
  const merged: HistoryCoverage[] = []
  for (const current of [...ranges, range].sort((a, b) => a.first - b.first)) {
    const previous = merged[merged.length - 1]
    if (previous && current.first <= previous.last + 1) {
      previous.last = Math.max(previous.last, current.last)
      if (current.first === previous.first && !current.hasMore) {
        previous.hasMore = false
        previous.before = null
      }
    } else {
      merged.push({ ...current })
    }
  }
  return merged
}

/** Own one workspace/session subscription; disconnects only stop HTTP readers. */
export class AgentBridgeClient {
  private state: AgentBridgeState
  private listeners = new Set<() => void>()
  private active = false
  private generation = 0
  private streamCursor: number | null = null
  private controller: AbortController | null = null
  private requests = new Set<AgentRequest<unknown>>()
  private reconnect: (() => void) | null = null
  private connectionId = 0
  private callbacks: AgentBridgeCallbacks = {}
  private pagedIds = new Set<string>()
  private hasPaged = false
  private coverage: HistoryCoverage[] = []
  private rowCursors = new Map<string, number>()
  private paging: { promise: Promise<void> } | null = null
  private failedHistory: { before: number | null; revision: number } | null =
    null
  private refreshId = 0
  private refreshing: { id: number; events: AgentEvent[] } | null = null
  private settledTurns = new Map<string, string>()
  private commandId = 0

  constructor(
    private readonly scope: AgentBridgeScope,
    private readonly api: AgentBridgeTransport = transport,
    private readonly retryMs = 1000,
  ) {
    this.state = initialAgentBridgeState(scope.sessionId)
  }

  getSnapshot = (): AgentBridgeState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(patch: Partial<AgentBridgeState>) {
    this.state = { ...this.state, ...patch }
    this.state.error =
      this.state.commandError ??
      this.state.historyError ??
      this.state.connectionError
    for (const listener of this.listeners) listener()
  }

  private current(generation: number) {
    return this.active && generation === this.generation
  }

  start(callbacks: AgentBridgeCallbacks = {}): void {
    if (this.active) return
    this.active = true
    this.callbacks = callbacks
    const generation = ++this.generation
    void this.run(generation, ++this.connectionId)
  }

  stop(): void {
    this.active = false
    ++this.generation
    this.controller?.abort()
    this.reconnect?.()
    for (const request of this.requests) request.cancel?.()
    this.requests.clear()
    this.paging = null
    this.refreshing = null
    this.publish({ connected: false, loadingOlder: false })
  }

  clearError = (): void => {
    this.failedHistory = null
    if (this.state.error !== null)
      this.publish({
        historyError: null,
        connectionError: null,
        connectionStatus: undefined,
        resumingStream: false,
        commandError: null,
      })
  }

  clearCommandError = (): void => {
    if (this.state.commandError !== null) this.publish({ commandError: null })
  }

  retryConnection = (): void => {
    if (!this.active) return
    ++this.connectionId
    this.controller?.abort()
    this.reconnect?.()
    this.publish({ connected: false })
    void this.run(this.generation, this.connectionId)
  }

  retryHistory = (): Promise<void> => {
    const failed = this.failedHistory
    if (
      !this.active ||
      !failed ||
      failed.revision !== this.state.historyRevision
    )
      return Promise.resolve()
    return failed.before === null
      ? this.refreshLatest(this.generation).then(() => {})
      : this.pageOlder(failed.before)
  }

  private async request<T>(request: AgentRequest<T>): Promise<T> {
    this.requests.add(request)
    try {
      return await request
    } finally {
      this.requests.delete(request)
    }
  }

  private invalidatePaging() {
    this.paging = null
    if (this.state.loadingOlder) this.publish({ loadingOlder: false })
  }

  private extendCoverage(event: AgentEvent) {
    const ordinal =
      event.ordinal ??
      (event.type === "message" ? event.message.ordinal : undefined)
    const latest = this.coverage[this.coverage.length - 1]
    if (latest && isOrdinal(ordinal) && ordinal > latest.last)
      latest.last = ordinal
  }

  private replaceSnapshot(
    snapshot: AgentSnapshot,
    rollback = false,
    replay: AgentEvent[] = [],
  ) {
    const revision = snapshot.history_revision ?? 0
    const changed = rollback || revision !== this.state.historyRevision
    // A verified full snapshot repairs a failed latest GET even at revision zero.
    // Earlier pages still need their own cursor, and a handshake carries no history.
    const recovered = changed || this.failedHistory?.before === null
    if (recovered) this.failedHistory = null
    if (changed) {
      this.pagedIds.clear()
      this.hasPaged = false
      this.coverage = []
      this.rowCursors.clear()
      this.invalidatePaging()
    }
    const positioned = snapshot.messages.every((message) =>
      isOrdinal(message.ordinal),
    )
    const first = snapshot.messages[0]?.ordinal ?? 0
    const floor = positioned && snapshot.has_more ? first : 0
    const older = changed
      ? []
      : this.state.messages.filter((message) =>
          positioned
            ? isOrdinal(message.ordinal) && message.ordinal < floor
            : this.pagedIds.has(message.id),
        )
    if (positioned) {
      this.coverage = this.coverage
        .filter((range) => range.first < floor)
        .map((range) => ({ ...range, last: Math.min(range.last, floor) }))
      this.coverage = mergeCoverage(this.coverage, {
        first: snapshot.has_more ? first : 0,
        last: snapshot.messages[snapshot.messages.length - 1]?.ordinal ?? 0,
        before: snapshot.before,
        hasMore: snapshot.has_more,
      })
    } else {
      this.coverage = []
    }
    for (const message of snapshot.messages)
      this.rowCursors.set(message.id, snapshot.cursor)
    let next: AgentBridgeState = {
      ...this.state,
      messages: historyRows(snapshot).reduce(upsert, [] as AgentMessage[]),
      activeTurn: snapshot.active_turn,
      runtimeStatus: snapshot.runtime_status ?? null,
      interactions: snapshot.interactions,
      cursor: snapshot.cursor,
      loading: false,
      historyRevision: revision,
      historyVersion: this.state.historyVersion + (changed ? 1 : 0),
      historyError: recovered ? null : this.state.historyError,
      historyStatus: recovered ? undefined : this.state.historyStatus,
      legacyDraft: snapshot.legacy_draft ?? null,
    }
    for (const event of replay) {
      next = reduceAgentEvent(next, event)
      this.extendCoverage(event)
      const id = eventMessageId(event)
      if (id)
        this.rowCursors.set(
          id,
          Math.max(this.rowCursors.get(id) ?? 0, event.seq),
        )
    }
    // Retained rows already contain concurrent updates outside the GET window.
    // Replaying a delta into a missing old row would otherwise replace its prefix.
    const snapshotIds = new Set(snapshot.messages.map((message) => message.id))
    const messages = next.messages.reduce(upsert, older)
    for (const message of older)
      if (!snapshotIds.has(message.id)) {
        const index = messages.findIndex((row) => row.id === message.id)
        messages[index] = message
      }
    const latest = positioned ? this.coverage[this.coverage.length - 1] : null
    const retainedIds = new Set(messages.map((message) => message.id))
    for (const id of this.rowCursors.keys())
      if (!retainedIds.has(id)) this.rowCursors.delete(id)
    this.publish({
      ...next,
      messages: orderMessages(messages),
      hasMore:
        latest?.hasMore ??
        (this.hasPaged ? this.state.hasMore : snapshot.has_more),
      before: latest
        ? latest.before
        : this.hasPaged
          ? this.state.before
          : snapshot.before,
    })
  }

  private async refreshLatest(
    generation: number,
    suppressError = false,
  ): Promise<AgentSnapshot | null> {
    const id = ++this.refreshId
    this.invalidatePaging()
    const historyVersion = this.state.historyVersion
    const cursorAtStart = this.state.cursor
    const pending = { id, events: [] as AgentEvent[] }
    this.refreshing = pending
    try {
      const raw = await this.request(this.api.messages(this.scope))
      if (!this.current(generation)) return null
      const snapshot = parseAgentSnapshot(raw)
      if (snapshot.session_id !== this.scope.sessionId)
        throw new Error("Invalid agent history response")
      if (
        this.refreshing?.id !== id ||
        historyVersion !== this.state.historyVersion
      )
        return null
      // A concurrent live frame may be newer than the GET's transaction.
      const replay = pending.events.filter(
        (event) => event.seq > snapshot.cursor,
      )
      this.replaceSnapshot(
        snapshot,
        cursorAtStart !== null && snapshot.cursor < cursorAtStart,
        replay,
      )
      this.streamCursor ??= snapshot.cursor
      return snapshot
    } catch (error) {
      if (
        !suppressError &&
        this.current(generation) &&
        this.refreshing?.id === id &&
        this.failedHistory?.before == null
      ) {
        this.failedHistory = {
          before: null,
          revision: this.state.historyRevision,
        }
        this.publish({
          loading: false,
          historyError: errorText(error),
          historyStatus:
            isRecord(error) && typeof error.status === "number"
              ? error.status
              : undefined,
        })
      }
      return null
    } finally {
      if (this.refreshing?.id === id) this.refreshing = null
    }
  }

  private confirmConnection() {
    if (!this.state.connected || this.state.connectionError !== null) {
      this.publish({
        connected: true,
        resumingStream: false,
        connectionError: null,
        connectionStatus: undefined,
      })
    }
  }

  private frame(frame: AgentSseFrame, generation: number) {
    if (!this.current(generation)) return
    if (frame.event === "connected") {
      this.confirmConnection()
      return
    }
    if (frame.event === "snapshot") {
      const snapshot = parseAgentSnapshot(JSON.parse(frame.data))
      if (snapshot.session_id !== this.scope.sessionId) return
      ++this.refreshId
      this.refreshing = null
      this.invalidatePaging()
      this.replaceSnapshot(
        snapshot,
        this.state.cursor !== null && snapshot.cursor < this.state.cursor,
      )
      this.streamCursor = snapshot.cursor
      this.confirmConnection()
      return
    }
    if (frame.event !== "agent") return
    const event = parseAgentEvent(JSON.parse(frame.data))
    if (
      !event ||
      event.session_id !== this.scope.sessionId ||
      (this.streamCursor !== null && event.seq <= this.streamCursor)
    )
      return
    this.streamCursor = event.seq
    this.refreshing?.events.push(event)
    this.confirmConnection()
    const previousVersion = this.state.historyVersion
    const covered = this.state.cursor !== null && event.seq <= this.state.cursor
    const messageId = eventMessageId(event)
    const previousMessages = this.state.messages
    this.state = reduceAgentEvent(this.state, event)
    if (messageId) {
      if (
        !covered &&
        event.seq <= (this.rowCursors.get(messageId) ?? 0) &&
        previousMessages.some((message) => message.id === messageId)
      ) {
        this.state = { ...this.state, messages: previousMessages }
      }
      if (
        covered &&
        event.seq > (this.rowCursors.get(messageId) ?? 0) &&
        this.state.messages.some((message) => message.id === messageId)
      ) {
        // A bounded GET did not read retained older rows; their own read cursor
        // decides whether a replayed delta is already included in their content.
        this.state = {
          ...this.state,
          messages: reduceAgentEvent({ ...this.state, cursor: null }, event)
            .messages,
        }
      }
      this.rowCursors.set(
        messageId,
        Math.max(this.rowCursors.get(messageId) ?? 0, event.seq),
      )
    }
    this.extendCoverage(event)
    if (covered && event.type === "turn_finished") {
      // The latest page cannot refresh retained older tool rows.
      this.state = {
        ...this.state,
        messages: settleMessages(this.state.messages, event),
      }
    }
    if (
      event.type === "history_reset" &&
      this.state.historyVersion === previousVersion
    ) {
      this.state = {
        ...this.state,
        historyVersion: previousVersion + 1,
      }
    }
    this.publish({})
    if (event.type === "turn_finished") {
      this.settledTurns.set(event.turn_id, event.state)
      if (event.withdrawn && typeof event.withdrawn_text === "string") {
        this.callbacks.onWithdraw?.(event.turn_id, event.withdrawn_text)
      }
    }
    this.callbacks.onEvent?.(event)
    if (event.type === "history_reset") {
      this.pagedIds.clear()
      this.hasPaged = false
      if (!covered) this.coverage = []
      if (!covered) this.rowCursors.clear()
      this.failedHistory = null
      this.publish({ historyError: null })
      void this.refreshLatest(generation)
    }
  }

  private async run(generation: number, connectionId: number) {
    const current = () =>
      this.current(generation) && connectionId === this.connectionId
    let failures = 0
    while (current()) {
      await this.refreshLatest(generation)
      if (!current()) return
      const controller = new AbortController()
      this.controller = controller
      let connectionStatus: number | undefined
      let connectedAt: number | undefined
      try {
        const response = await this.api.events(
          this.scope,
          this.streamCursor,
          controller.signal,
        )
        if (!current()) {
          void response.body?.cancel().catch(() => {})
          return
        }
        if (!response.ok) {
          connectionStatus = response.status
          throw new Error(`Agent connection failed (${response.status})`)
        }
        if (
          !response.body ||
          !response.headers.get("content-type")?.includes("text/event-stream")
        ) {
          throw new Error("Invalid agent event stream")
        }
        await readAgentEventStream(
          response.body,
          (frame) => {
            if (!current()) return
            this.frame(frame, generation)
            if (this.state.connected) connectedAt ??= Date.now()
          },
          controller.signal,
        )
        if (!current()) return
        throw new Error("Agent connection interrupted; reconnecting")
      } catch (error) {
        if (!current()) return
        // Repeated handshake/EOF cycles must not keep resetting the backoff.
        if (connectedAt !== undefined && Date.now() - connectedAt >= 5000)
          failures = 0
        this.publish({
          connected: false,
          connectionError: errorText(error),
          connectionStatus,
          // Losing an established stream initiates a reconnect. Its scheduled
          // backoff is not evidence that the next subscription has failed.
          resumingStream: connectedAt !== undefined,
        })
        if (connectionStatus === 401 || connectionStatus === 403) return
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            this.reconnect = null
            resolve()
          },
          Math.min(this.retryMs * 2 ** failures++, 15000),
        )
        this.reconnect = () => {
          clearTimeout(timer)
          this.reconnect = null
          resolve()
        }
      })
    }
  }

  loadOlder = (): Promise<void> => {
    if (this.paging) return this.paging.promise
    if (!this.active || !this.state.hasMore || this.state.before === null)
      return Promise.resolve()
    return this.pageOlder(this.state.before)
  }

  private pageOlder(before: number): Promise<void> {
    if (this.paging) return this.paging.promise
    const generation = this.generation
    const version = this.state.historyVersion
    const revision = this.state.historyRevision
    const refreshId = this.refreshId
    const page = { promise: Promise.resolve() }
    this.paging = page
    const current = () =>
      this.current(generation) &&
      this.paging === page &&
      version === this.state.historyVersion &&
      refreshId === this.refreshId
    this.publish({ loadingOlder: true })
    const pending = (async () => {
      try {
        const raw = await this.request(this.api.messages(this.scope, before))
        if (!current()) return
        const snapshot = parseAgentSnapshot(raw)
        if (snapshot.session_id !== this.scope.sessionId)
          throw new Error("Invalid agent history response")
        if ((snapshot.history_revision ?? 0) !== revision) {
          void this.refreshLatest(generation)
          return
        }
        for (const message of snapshot.messages) this.pagedIds.add(message.id)
        this.hasPaged = true
        if (snapshot.messages.every((message) => isOrdinal(message.ordinal))) {
          this.coverage = mergeCoverage(this.coverage, {
            first: snapshot.has_more
              ? (snapshot.messages[0]?.ordinal ?? before)
              : 0,
            last: before,
            before: snapshot.before,
            hasMore: snapshot.has_more,
          })
        } else {
          this.coverage = []
        }
        const currentIds = new Set(
          this.state.messages.map((message) => message.id),
        )
        for (const message of snapshot.messages)
          if (!currentIds.has(message.id))
            this.rowCursors.set(message.id, snapshot.cursor)
        const latest = this.coverage[this.coverage.length - 1]
        const succeeded =
          this.failedHistory === null || this.failedHistory.before === before
        if (succeeded) this.failedHistory = null
        this.publish({
          messages: orderMessages(
            this.state.messages.reduce(upsert, historyRows(snapshot)),
          ),
          hasMore: latest?.hasMore ?? snapshot.has_more,
          before: latest ? latest.before : snapshot.before,
          historyError: succeeded ? null : this.state.historyError,
        })
      } catch (error) {
        if (!current()) return
        this.failedHistory = { before, revision }
        this.publish({
          historyError: errorText(error),
          historyStatus:
            isRecord(error) && typeof error.status === "number"
              ? error.status
              : undefined,
        })
        throw error
      } finally {
        if (this.paging === page) {
          this.paging = null
          this.publish({ loadingOlder: false })
        }
      }
    })()
    page.promise = pending
    return pending
  }

  private async command<T>(execute: () => AgentRequest<T>): Promise<T> {
    if (!this.active) throw new Error("The agent conversation is not connected")
    const generation = this.generation
    const id = ++this.commandId
    try {
      const result = await this.request(execute())
      if (
        this.current(generation) &&
        id === this.commandId &&
        this.state.commandError !== null
      )
        this.publish({ commandError: null })
      return result
    } catch (error) {
      if (this.current(generation) && id === this.commandId)
        this.publish({ commandError: errorText(error) })
      throw error
    }
  }

  private acknowledgedTurn(
    turnId: string,
    snapshot?: AgentSnapshot | null,
  ): AgentAcceptance | null {
    const terminal = this.settledTurns.get(turnId)
    const active =
      this.state.activeTurn?.turn_id === turnId
        ? this.state.activeTurn
        : snapshot?.active_turn?.turn_id === turnId
          ? snapshot.active_turn
          : null
    const accepted = [
      ...this.state.messages,
      ...(snapshot?.messages ?? []),
    ].some(
      (message) =>
        message.turn_id === turnId ||
        (message.role === "user" && message.id === turnId),
    )
    return terminal || active || accepted
      ? {
          turn_id: turnId,
          state: terminal ?? active?.state ?? "accepted",
          created: false,
        }
      : null
  }

  send = async (
    text: string,
    options: AgentSendOptions = {},
  ): Promise<AgentAcceptance> => {
    const turnId = options.turnId ?? crypto.randomUUID()
    const cursor = this.state.cursor
    const generation = this.generation
    let reconciled = false
    const result = await this.command(async () => {
      try {
        return await this.request(
          this.api.send(this.scope, text, { ...options, turnId }),
        )
      } catch (error) {
        if (!this.current(generation)) throw error
        const status =
          error && typeof error === "object" && "status" in error
            ? error.status
            : null
        if (typeof status === "number" && status >= 400 && status < 500) {
          // A definite refusal is not a lost acknowledgement of this command.
          if (status === 409) await this.refreshLatest(generation, true)
          throw error
        }
        let accepted = this.acknowledgedTurn(turnId)
        if (!accepted) {
          // Reconcile one lost acknowledgement without replaying the command.
          const snapshot = await this.refreshLatest(generation, true)
          if (!this.current(generation)) throw error
          accepted = this.acknowledgedTurn(turnId, snapshot)
        }
        if (!accepted) throw error
        reconciled = true
        return accepted
      }
    })
    if (this.current(generation) && this.state.legacyDraft !== null) {
      this.publish({ legacyDraft: null })
    }
    if (
      this.current(generation) &&
      !reconciled &&
      this.state.cursor === cursor &&
      !this.state.activeTurn &&
      !this.settledTurns.has(result.turn_id) &&
      ["accepted", "running", "cancelling"].includes(result.state)
    ) {
      this.publish({
        activeTurn: { turn_id: result.turn_id, state: result.state },
      })
    }
    return result
  }

  cancel = async (turnId: string): Promise<Record<string, unknown>> => {
    const generation = this.generation
    const result = await this.command(() => this.api.cancel(this.scope, turnId))
    if (
      this.current(generation) &&
      result.cancelled === true &&
      this.state.activeTurn?.turn_id === turnId
    ) {
      this.publish({
        activeTurn: { ...this.state.activeTurn, state: "cancelling" },
      })
    }
    return result
  }

  answer = async (
    id: string,
    answer: AgentAnswer,
  ): Promise<Record<string, unknown>> => {
    const generation = this.generation
    const result = await this.command(() =>
      this.api.answer(this.scope, id, answer),
    )
    if (this.current(generation) && result.answered === true) {
      this.publish({
        interactions: this.state.interactions.filter(
          (interaction) => interaction.id !== id,
        ),
      })
    }
    return result
  }
}
