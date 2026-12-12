import { afterEach, expect, test, vi } from "vitest"
import {
  type AgentErrorDetail,
  type AgentRuntimeStatus,
  Llm4AdAgentBridgeService,
  OpenAPI,
} from "../src/client"
import {
  AgentBridgeClient,
  type AgentBridgeTransport,
  type AgentEvent,
  type AgentMessage,
  type AgentSnapshot,
  agentEventsUrl,
  createAgentSseParser,
  initialAgentBridgeState,
  parseAgentEvent,
  parseAgentSnapshot,
  readAgentEventStream,
  reduceAgentEvent,
} from "../src/lib/agentBridge"

const scope = { workspaceId: "workspace-a", sessionId: "session-a" }

test("thinking blocks stream with their native lifecycle and settle independently", () => {
  let state = initialAgentBridgeState(scope.sessionId)
  state = reduceAgentEvent(
    state,
    event(1, {
      type: "thinking_delta",
      message_id: "native:thinking",
      text: "First thought",
      status: "running",
      parent_tool_use_id: null,
    } as Extract<AgentEvent, { type: "thinking_delta" | "text_delta" }>),
  )
  expect(state.messages[0]).toMatchObject({
    content: "First thought",
    status: "running",
    parent_tool_use_id: null,
  })
  state = reduceAgentEvent(
    state,
    event(2, {
      type: "thinking_delta",
      message_id: "child:thinking",
      text: "Child thought",
      status: "running",
      parent_tool_use_id: "launch",
    } as Extract<AgentEvent, { type: "thinking_delta" | "text_delta" }>),
  )
  state = reduceAgentEvent(
    state,
    event(3, {
      type: "message",
      message: {
        id: "native:thinking",
        role: "assistant",
        kind: "thinking",
        content: "First thought",
        status: "completed",
        parent_tool_use_id: null,
      },
    }),
  )
  expect(state.messages).toHaveLength(2)
  expect(state.messages[0].status).toBe("completed")
  expect(state.messages[1]).toMatchObject({
    status: "running",
    parent_tool_use_id: "launch",
  })
})

test("canonical root and child attribution survives streamed row updates", () => {
  const initial = initialAgentBridgeState(scope.sessionId)
  const child = reduceAgentEvent(
    initial,
    event(1, {
      type: "text_delta",
      message_id: "child-text",
      text: "Child",
      parent_tool_use_id: "launch",
    }),
  )
  expect(child.messages[0].parent_tool_use_id).toBe("launch")
  const root = reduceAgentEvent(
    child,
    event(2, {
      type: "thinking_delta",
      message_id: "root-thought",
      text: "Root",
      parent_tool_use_id: null,
    }),
  )
  expect(root.messages[1]).toHaveProperty("parent_tool_use_id", null)
  const unknown = reduceAgentEvent(
    root,
    event(3, {
      type: "text_delta",
      message_id: "unknown-text",
      text: "Unknown",
    }),
  )
  expect(unknown.messages[2]).not.toHaveProperty("parent_tool_use_id")
})

test("late tool metadata enriches one completed call without reviving or losing its result", () => {
  let state = reduceAgentEvent(
    initialAgentBridgeState(scope.sessionId),
    event(1, {
      type: "tool_end",
      tool_use_id: "read-1",
      tool_name: "Read",
      content: "Exact output",
      status: "completed",
    }),
  )
  state = reduceAgentEvent(
    state,
    event(2, {
      type: "tool_start",
      tool_use_id: "read-1",
      tool_name: "Read",
      parent_tool_use_id: "launch",
      agent_id: "helper",
    }),
  )
  expect(state.messages).toHaveLength(1)
  expect(state.messages[0]).toMatchObject({
    status: "completed",
    content: "Exact output",
    parent_tool_use_id: "launch",
    agent_id: "helper",
  })
})

test("task progress retains the spawning call and task classification", () => {
  let state = reduceAgentEvent(
    initialAgentBridgeState(scope.sessionId),
    event(1, {
      type: "agent_status",
      task_id: "task",
      task_type: "local_agent",
      tool_use_id: "launch",
      description: "Read papers",
      status: "running",
    }),
  )
  state = reduceAgentEvent(
    state,
    event(2, {
      type: "agent_status",
      task_id: "task",
      description: "",
      status: "completed",
    }),
  )
  expect(state.messages).toHaveLength(1)
  expect(state.messages[0]).toMatchObject({
    task_type: "local_agent",
    tool_use_id: "launch",
    content: "Read papers",
    status: "completed",
  })
})

test("an edit sends its captured history revision and does not replay a stale rejection", async () => {
  const h = harness(snapshot({ history_revision: 7, messages: [user("old")] }))
  h.client.start()
  await h.ready()
  const rejection = { body: { detail: { code: "HISTORY_REVISION_MISMATCH" } } }
  h.api.send.mockRejectedValueOnce(rejection)
  h.api.messages.mockResolvedValueOnce(
    snapshot({ history_revision: 8, messages: [user("new")] }),
  )
  await expect(
    h.client.send("Edited", {
      turnId: "edit-at-7",
      replaceMessageId: "old",
      expectedHistoryRevision: 7,
    }),
  ).rejects.toBe(rejection)
  expect(h.api.send).toHaveBeenCalledExactlyOnceWith(scope, "Edited", {
    turnId: "edit-at-7",
    replaceMessageId: "old",
    expectedHistoryRevision: 7,
  })
  expect(h.client.getSnapshot().historyRevision).toBe(8)
})
const runtimeProgress = (
  patch: Partial<AgentRuntimeStatus> = {},
): AgentRuntimeStatus => ({
  turn_id: "turn-1",
  phase: "waiting_model",
  source: "sdk",
  updated_at: "2026-12-08T03:30:00Z",
  ...patch,
})
const stopped: AgentBridgeClient[] = []
const snapshot = (patch: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  session_id: scope.sessionId,
  messages: [],
  active_turn: null,
  interactions: [],
  cursor: 0,
  history_revision: 0,
  has_more: false,
  before: null,
  ...patch,
})
const event = (seq: number, payload: Record<string, unknown>): AgentEvent =>
  ({
    seq,
    session_id: scope.sessionId,
    turn_id: "turn-1",
    timestamp: "2026-12-07T00:00:00Z",
    ...payload,
  }) as AgentEvent
const user = (id: string, text = id): AgentMessage => ({
  id,
  turn_id: id,
  role: "user",
  content: text,
})
const rows = (first: number, last: number): AgentMessage[] =>
  Array.from({ length: last - first + 1 }, (_, index) => ({
    ...user(`row-${first + index}`),
    ordinal: first + index,
  }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function wire() {
  let sink!: ReadableStreamDefaultController<Uint8Array>
  const cancelled = vi.fn()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      sink = controller
    },
    cancel: cancelled,
  })
  return {
    response: new Response(stream, {
      headers: { "Content-Type": "text/event-stream" },
    }),
    cancelled,
    raw: (text: string) => sink.enqueue(new TextEncoder().encode(text)),
    push: (data: unknown, type = "agent") =>
      sink.enqueue(
        new TextEncoder().encode(
          `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`,
        ),
      ),
    close: () => sink.close(),
  }
}

function harness(initial = snapshot(), localScope = scope) {
  const wires: ReturnType<typeof wire>[] = []
  const messages = vi.fn<AgentBridgeTransport["messages"]>(() =>
    Promise.resolve(initial),
  )
  const events = vi.fn<AgentBridgeTransport["events"]>(async () => {
    const stream = wire()
    wires.push(stream)
    return stream.response
  })
  const send = vi.fn<AgentBridgeTransport["send"]>(
    async (_scope, _text, options) => ({
      turn_id: options.turnId,
      state: "accepted",
      created: true,
    }),
  )
  const cancel = vi.fn<AgentBridgeTransport["cancel"]>(async () => ({
    cancelled: true,
  }))
  const answer = vi.fn<AgentBridgeTransport["answer"]>(async () => ({
    answered: true,
  }))
  const api = { messages, events, send, cancel, answer }
  const client = new AgentBridgeClient(localScope, api, 1)
  stopped.push(client)
  const ready = async () => {
    await vi.waitFor(() => expect(wires).toHaveLength(1))
    wires[0].push({}, "connected")
    await vi.waitFor(() => expect(client.getSnapshot().connected).toBe(true))
  }
  return { client, api, wires, ready }
}

afterEach(() => {
  for (const client of stopped.splice(0)) client.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test("SSE parses CRLF, CR, LF, comments, multiline data and persistent IDs", () => {
  const frames: unknown[] = []
  const parser = createAgentSseParser((frame) => frames.push(frame))
  for (const character of "\uFEFF: keepalive\r\nid: 3\r\nevent: snapshot\r\ndata: first\r\ndata: second\r\n\r\nid: bad\0id\ndata: final\n\ndata: discarded")
    parser.push(character)
  expect(frames).toEqual([
    { event: "snapshot", data: "first\nsecond", id: "3" },
    { event: "message", data: "final", id: "3" },
  ])
  parser.push("\r\r")
  expect(frames).toHaveLength(3)
})

test("stream decoder preserves UTF-8 split at every byte and discards incomplete EOF", async () => {
  const body = new TextEncoder().encode(
    'event: agent\r\ndata: {"text":"中文🧪",\r\ndata: "n":1}\r\n\r\ndata: incomplete',
  )
  const frames: string[] = []
  await readAgentEventStream(
    new ReadableStream({
      start(controller) {
        for (const byte of body) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }),
    (frame) => frames.push(frame.data),
    new AbortController().signal,
  )
  expect(frames).toEqual(['{"text":"中文🧪",\n"n":1}'])
  expect(JSON.parse(frames[0])).toEqual({ text: "中文🧪", n: 1 })
})

test("abort cancels a pending stream read without dispatching partial data", async () => {
  const stream = wire()
  const controller = new AbortController()
  const frames = vi.fn()
  const reading = readAgentEventStream(
    stream.response.body!,
    frames,
    controller.signal,
  )
  stream.raw("data: partial")
  controller.abort()
  await reading
  expect(stream.cancelled).toHaveBeenCalledTimes(1)
  expect(frames).not.toHaveBeenCalled()
})

test("full raw message and typed tool metadata survive snapshot parsing", () => {
  const message = {
    id: "native:0",
    native_message_id: "native",
    role: "tool",
    content: [{ type: "image", source: { data: "raw" } }],
    input: {
      questions: [{ question: "Question?", options: [{ label: "A" }] }],
    },
    raw_content: { unknown_sdk_field: ["exact", "  whitespace\n"] },
    parent_tool_use_id: "parent",
    tool_name: "AskUserQuestion",
    tool_use_id: "tool-1",
  }
  const result = parseAgentSnapshot(snapshot({ messages: [message] }))
  expect(result.messages[0]).toEqual(message)
  expect(() =>
    parseAgentSnapshot({ ...snapshot(), messages: [{ content: "no id" }] }),
  ).toThrow("Invalid agent history")
  expect(() =>
    parseAgentEvent({ ...event(1, { type: "text_delta" }), text: 1 }),
  ).toThrow("Invalid agent event")
  expect(parseAgentEvent(event(1, { type: "native_session" }))).toBeNull()
})

test("history metadata defaults support legacy fixtures and reject invalid positions", () => {
  expect(
    parseAgentSnapshot({ ...snapshot(), history_revision: undefined })
      .history_revision,
  ).toBe(0)
  expect(
    parseAgentSnapshot(snapshot({ history_revision: 7, messages: rows(1, 2) })),
  ).toMatchObject({ history_revision: 7, messages: rows(1, 2) })
  for (const ordinal of [0, -1, 1.5, "1", null]) {
    expect(() =>
      parseAgentSnapshot(
        snapshot({
          messages: [{ ...user("invalid"), ordinal }] as AgentMessage[],
        }),
      ),
    ).toThrow("Invalid agent history")
    expect(() =>
      parseAgentEvent(
        event(1, {
          type: "text_delta",
          message_id: "invalid",
          text: "x",
          ordinal,
        }),
      ),
    ).toThrow("Invalid agent event")
  }
  for (const history_revision of [-1, 0.5, "1", null]) {
    expect(() =>
      parseAgentSnapshot({ ...snapshot(), history_revision }),
    ).toThrow("Invalid agent history")
    expect(() =>
      parseAgentEvent(event(1, { type: "history_reset", history_revision })),
    ).toThrow("Invalid agent event")
  }
})

test("one failed turn retains its structured diagnostic and removes only its exact SDK error rows", () => {
  const detail: AgentErrorDetail = {
    code: "connection_reset",
    source: "provider",
    technical_detail: "API Error: Unable to connect to API (ECONNRESET)",
    occurred_at: "2026-12-07T08:41:54.765Z",
    sdk_error: "unknown",
    http_status: null,
    retryable: true,
    historical: false,
  }
  let state = {
    ...initialAgentBridgeState(scope.sessionId),
    messages: [
      {
        id: "partial",
        role: "assistant",
        turn_id: "turn-1",
        content: "Saved partial analysis",
      },
      {
        id: "sdk-error",
        role: "assistant",
        turn_id: "turn-1",
        content: detail.technical_detail,
      },
      {
        id: "unrelated",
        role: "assistant",
        turn_id: "another-turn",
        content: "Unrelated saved response",
      },
      {
        id: "native-old",
        role: "assistant",
        kind: "error",
        content: detail.technical_detail,
        error_detail: { ...detail, historical: true },
      },
    ],
  }
  state = reduceAgentEvent(
    state,
    parseAgentEvent(
      event(1, {
        type: "turn_finished",
        state: "failed",
        withdrawn: false,
        error: detail.technical_detail,
        error_detail: detail,
        error_message_ids: ["sdk-error", "unrelated", "native-old"],
      }),
    )!,
  )
  expect(state.messages.map((message) => message.id)).toEqual([
    "partial",
    "unrelated",
    "native-old",
    "turn-1:error",
  ])
  expect(state.messages[3]).toMatchObject({
    kind: "error",
    error_detail: detail,
    created_at: detail.occurred_at,
    turn_id: "turn-1",
  })
  expect(
    parseAgentSnapshot(snapshot({ messages: state.messages })).messages,
  ).toEqual(state.messages)
})

for (const finalState of ["completed", "cancelled"] as const) {
  test(`a ${finalState} turn removes only identified SDK error artifacts without leaving a failed reply`, () => {
    const state = {
      ...initialAgentBridgeState(scope.sessionId),
      messages: [
        {
          id: "sdk-error",
          role: "assistant",
          turn_id: "turn-1",
          content: "Temporary SDK error",
        },
        {
          id: "analysis",
          role: "assistant",
          turn_id: "turn-1",
          content: "Saved analysis",
        },
        {
          id: "quoted",
          role: "assistant",
          turn_id: "turn-1",
          content: "API Error: appears in this ordinary explanation",
        },
      ],
    }
    const settled = reduceAgentEvent(
      state,
      parseAgentEvent(
        event(1, {
          type: "turn_finished",
          state: finalState,
          withdrawn: false,
          error_message_ids: ["sdk-error"],
        }),
      )!,
    )
    expect(settled.messages.map((message) => message.id)).toEqual([
      "analysis",
      "quoted",
    ])
    expect(settled.messages.every((message) => message.kind !== "error")).toBe(
      true,
    )
  })
}

test("a structured-only terminal failure stays visible and malformed error IDs are rejected", () => {
  const detail: AgentErrorDetail = {
    code: "unknown",
    source: "provider",
    technical_detail: "",
    sdk_error: "future_native_failure",
  }
  const state = reduceAgentEvent(
    initialAgentBridgeState(scope.sessionId),
    parseAgentEvent(
      event(1, {
        type: "turn_finished",
        state: "failed",
        withdrawn: false,
        error_detail: detail,
      }),
    )!,
  )
  expect(state.messages).toHaveLength(1)
  expect(state.messages[0]).toMatchObject({
    kind: "error",
    error_detail: detail,
  })
  for (const error_message_ids of ["not-a-list", [1], [null]])
    expect(() =>
      parseAgentEvent(
        event(1, {
          type: "turn_finished",
          state: "failed",
          withdrawn: false,
          error_message_ids,
        }),
      ),
    ).toThrow("Invalid agent event")
})

test("all persisted live-row event kinds carry their ordinal without duplicate IDs", () => {
  let state = initialAgentBridgeState(scope.sessionId)
  for (const frame of [
    event(1, { type: "message", ordinal: 10, message: user("turn-1") }),
    event(2, { type: "user_anchor", ordinal: 10, native_message_id: "native" }),
    event(3, {
      type: "thinking_delta",
      ordinal: 20,
      message_id: "thinking",
      text: "reason",
    }),
    event(4, {
      type: "text_delta",
      ordinal: 30,
      message_id: "text",
      text: "answer",
    }),
    event(5, {
      type: "tool_start",
      ordinal: 40,
      tool_use_id: "tool",
      tool_name: "Read",
    }),
    event(6, {
      type: "agent_status",
      ordinal: 50,
      task_id: "task",
      description: "child",
    }),
    event(7, {
      type: "tool_end",
      ordinal: 40,
      tool_use_id: "tool",
      content: "result",
    }),
    event(8, {
      type: "message",
      ordinal: 30,
      message: { id: "text", role: "assistant", content: "final", ordinal: 30 },
    }),
  ])
    state = reduceAgentEvent(state, parseAgentEvent(frame)!)
  expect(state.messages.map(({ id, ordinal }) => ({ id, ordinal }))).toEqual([
    { id: "turn-1", ordinal: 10 },
    { id: "thinking", ordinal: 20 },
    { id: "text", ordinal: 30 },
    { id: "tool", ordinal: 40 },
    { id: "agent:task", ordinal: 50 },
  ])
  state = reduceAgentEvent(
    state,
    event(9, { type: "history_reset", history_revision: 2 }),
  )
  expect(state).toMatchObject({
    messages: [],
    historyVersion: 1,
    historyRevision: 2,
  })
})

test("same content stays distinct; repeated exact message IDs update in place", () => {
  let state = initialAgentBridgeState(scope.sessionId)
  for (const frame of [
    event(1, { type: "message", message: user("u1", "same") }),
    event(2, { type: "message", message: user("u2", "same") }),
    event(3, {
      type: "message",
      message: { ...user("u1", "same"), native_message_id: "n1" },
    }),
  ])
    state = reduceAgentEvent(state, frame)
  expect(state.messages.map((message) => message.id)).toEqual(["u1", "u2"])
  expect(state.messages[0].native_message_id).toBe("n1")
  expect(reduceAgentEvent(state, event(2, { type: "history_reset" }))).toBe(
    state,
  )
  expect(
    reduceAgentEvent(state, {
      ...event(4, { type: "history_reset" }),
      session_id: "other",
    }),
  ).toBe(state)
})

test("delta replay is idempotent and final full messages replace partial text", () => {
  let state = initialAgentBridgeState(scope.sessionId)
  const delta = event(1, {
    type: "text_delta",
    message_id: "answer",
    text: "半",
    parent_tool_use_id: "parent",
  })
  state = reduceAgentEvent(reduceAgentEvent(state, delta), delta)
  state = reduceAgentEvent(
    state,
    event(2, {
      type: "thinking_delta",
      message_id: "answer:thinking",
      text: "Reason",
    }),
  )
  state = reduceAgentEvent(
    state,
    event(3, {
      type: "message",
      message: {
        id: "answer",
        role: "assistant",
        kind: "text",
        content: "完整",
        native_message_id: "native-uuid",
      },
    }),
  )
  expect(state.messages).toHaveLength(2)
  expect(state.messages[0]).toMatchObject({
    id: "answer",
    content: "完整",
    parent_tool_use_id: "parent",
    native_message_id: "native-uuid",
  })
  expect(state.messages[1]).toMatchObject({
    kind: "thinking",
    content: "Reason",
  })
})

test("tool completion merges stable IDs and retains name, input and parent", () => {
  let state = reduceAgentEvent(
    initialAgentBridgeState(scope.sessionId),
    event(1, {
      type: "tool_start",
      tool_use_id: "tool",
      tool_name: "Read",
      input: { file_path: "source.typ" },
      parent_tool_use_id: "agent",
    }),
  )
  state = reduceAgentEvent(
    state,
    event(2, {
      type: "tool_end",
      tool_use_id: "tool",
      content: [{ type: "text", text: "all\nraw" }],
      status: "failed",
    }),
  )
  expect(state.messages).toHaveLength(1)
  expect(state.messages[0]).toMatchObject({
    id: "tool",
    kind: "tool",
    status: "failed",
    tool_name: "Read",
    input: { file_path: "source.typ" },
    parent_tool_use_id: "agent",
    content: [{ type: "text", text: "all\nraw" }],
  })
})

test("native user anchors and task status coalesce with persisted snapshot rows", () => {
  let state = {
    ...initialAgentBridgeState(scope.sessionId),
    messages: [
      user("turn-1"),
      { id: "agent:task", role: "assistant", kind: "agent", content: "old" },
    ],
  }
  state = reduceAgentEvent(
    state,
    event(1, { type: "user_anchor", native_message_id: "native-uuid" }),
  )
  state = reduceAgentEvent(
    state,
    event(2, {
      type: "agent_status",
      task_id: "task",
      status: "completed",
      description: "Saved result",
    }),
  )
  state = reduceAgentEvent(
    state,
    event(3, {
      type: "user_anchor",
      turn_id: "unknown",
      native_message_id: "never-added",
    }),
  )
  expect(state.messages).toHaveLength(2)
  expect(state.messages[0]).toMatchObject({ native_message_id: "native-uuid" })
  expect(state.messages[1]).toMatchObject({
    id: "agent:task",
    kind: "agent",
    task_id: "task",
    content: "Saved result",
    status: "completed",
  })
})

test("terminal failure reuses the durable error ID and preserves a newer active turn", () => {
  let state = {
    ...initialAgentBridgeState(scope.sessionId),
    activeTurn: { turn_id: "newer", state: "running" },
    messages: [
      { id: "turn-1:error", role: "assistant", kind: "error", content: "old" },
    ],
    interactions: [
      { id: "q", turn_id: "newer", tool_name: "AskUserQuestion", input: {} },
    ],
  }
  state = reduceAgentEvent(
    state,
    event(1, {
      type: "turn_finished",
      state: "failed",
      withdrawn: false,
      error: "Exact error",
    }),
  )
  expect(state.activeTurn?.turn_id).toBe("newer")
  expect(state.interactions).toHaveLength(1)
  expect(state.messages).toHaveLength(1)
  expect(state.messages[0]).toMatchObject({
    id: "turn-1:error",
    content: "Exact error",
  })
})

test("partial cancellation retains text, marks running tools interrupted, and closes its questions", () => {
  let state = initialAgentBridgeState(scope.sessionId)
  for (const frame of [
    event(1, { type: "turn_started", state: "accepted" }),
    event(2, { type: "text_delta", message_id: "answer", text: "Partial" }),
    event(3, {
      type: "tool_start",
      tool_use_id: "tool",
      tool_name: "Read",
      input: {},
    }),
    event(4, {
      type: "interaction",
      interaction: {
        id: "question",
        tool_name: "AskUserQuestion",
        input: { questions: [] },
      },
    }),
    event(5, { type: "turn_cancelling" }),
    event(6, { type: "turn_finished", state: "cancelled", withdrawn: false }),
  ])
    state = reduceAgentEvent(state, frame)
  expect(state.activeTurn).toBeNull()
  expect(state.messages).toHaveLength(2)
  expect(state.messages[0].content).toBe("Partial")
  expect(state.messages[1].status).toBe("interrupted")
  expect(state.interactions).toEqual([])
})

test("cancelling immediately clears only the owning turn's pending questions", () => {
  const state = {
    ...initialAgentBridgeState(scope.sessionId),
    activeTurn: { turn_id: "turn-1", state: "running" },
    interactions: [
      {
        id: "current",
        turn_id: "turn-1",
        tool_name: "AskUserQuestion",
        input: {},
      },
      { id: "legacy", tool_name: "AskUserQuestion", input: {} },
      {
        id: "other",
        turn_id: "turn-2",
        tool_name: "AskUserQuestion",
        input: {},
      },
    ],
  }
  const cancelled = reduceAgentEvent(
    state,
    event(1, { type: "turn_cancelling" }),
  )
  expect(cancelled.activeTurn?.state).toBe("cancelling")
  expect(cancelled.interactions.map((interaction) => interaction.id)).toEqual([
    "other",
  ])
  expect(state.interactions).toHaveLength(3)
})

test("withdrawal removes only exact turn-tagged rows", () => {
  let state = {
    ...initialAgentBridgeState(scope.sessionId),
    messages: [user("turn-1"), user("other", "same text")],
  }
  state = reduceAgentEvent(
    state,
    event(1, {
      type: "turn_finished",
      state: "cancelled",
      withdrawn: true,
      withdrawn_text: "turn-1",
    }),
  )
  expect(state.messages.map((message) => message.id)).toEqual(["other"])
})

test("idle subscriptions stay open; stopping only closes HTTP readers", async () => {
  const h = harness(snapshot({ cursor: 40 }))
  h.client.start()
  await h.ready()
  expect(h.api.events).toHaveBeenCalledWith(scope, 40, expect.any(AbortSignal))
  expect(h.client.getSnapshot()).toMatchObject({
    loading: false,
    activeTurn: null,
  })
  h.wires[0].raw(": heartbeat\n\n")
  expect(h.client.getSnapshot().connected).toBe(true)
  h.client.stop()
  await vi.waitFor(() => expect(h.wires[0].cancelled).toHaveBeenCalledOnce())
  expect(h.api.cancel).not.toHaveBeenCalled()
})

test("successive turns keep global cursors and ignore duplicate or foreign frames", async () => {
  const h = harness(snapshot({ cursor: 80 }))
  const received = vi.fn()
  h.client.start({ onEvent: received })
  await h.ready()
  h.wires[0].push(event(81, { type: "message", message: user("turn-1") }))
  h.wires[0].push(
    event(82, { type: "turn_finished", state: "completed", withdrawn: false }),
  )
  h.wires[0].push(
    event(83, { type: "turn_started", turn_id: "turn-2", state: "accepted" }),
  )
  h.wires[0].push(
    event(83, { type: "turn_started", turn_id: "turn-2", state: "accepted" }),
  )
  h.wires[0].push(
    event(900, { type: "history_reset", session_id: "other-session" }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(83))
  expect(h.client.getSnapshot().activeTurn?.turn_id).toBe("turn-2")
  expect(received).toHaveBeenCalledTimes(3)
})

test("reconnect snapshot is authoritative while replay delivers withdrawal exactly once", async () => {
  const h = harness(
    snapshot({
      cursor: 10,
      messages: [user("turn-1")],
      has_more: true,
      before: 5,
    }),
  )
  const withdraw = vi.fn()
  h.client.start({ onWithdraw: withdraw })
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({ messages: [user("older")], cursor: 10 }),
  )
  await h.client.loadOlder()
  h.api.messages.mockResolvedValue(
    snapshot({ cursor: 12, messages: [user("newer")] }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  expect(h.api.events.mock.calls[1][1]).toBe(10)
  h.wires[1].push({}, "connected")
  const terminal = event(11, {
    type: "turn_finished",
    state: "cancelled",
    withdrawn: true,
    withdrawn_text: "original",
  })
  h.wires[1].push(terminal)
  h.wires[1].push(terminal)
  h.wires[1].push(
    event(12, { type: "message", turn_id: "newer", message: user("newer") }),
  )
  await vi.waitFor(() =>
    expect(withdraw).toHaveBeenCalledExactlyOnceWith("turn-1", "original"),
  )
  expect(h.client.getSnapshot().messages.map((message) => message.id)).toEqual([
    "older",
    "newer",
  ])
  expect(h.client.getSnapshot().error).toBeNull()
})

test("history reset invalidates an older page even when a reconnect snapshot already covers its sequence", async () => {
  const h = harness(
    snapshot({ cursor: 1, messages: [user("old")], has_more: true, before: 5 }),
  )
  h.client.start()
  await h.ready()
  const page = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => page.promise)
  const loadingOlder = h.client.loadOlder()
  h.api.messages.mockResolvedValue(
    snapshot({ cursor: 4, messages: [user("replacement")] }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  h.wires[1].push({}, "connected")
  h.wires[1].push(event(2, { type: "history_reset", turn_id: "replacement" }))
  await vi.waitFor(() => expect(h.api.messages).toHaveBeenCalledTimes(4))
  page.resolve(snapshot({ messages: [user("removed-branch")], cursor: 4 }))
  await loadingOlder
  expect(h.client.getSnapshot().messages.map((message) => message.id)).toEqual([
    "replacement",
  ])
})

test("live events newer than a reset refresh are rebased without inventing another reset", async () => {
  const h = harness(snapshot({ cursor: 1 }))
  h.client.start()
  await h.ready()
  const refresh = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => refresh.promise)
  h.wires[0].push(event(2, { type: "history_reset" }))
  await vi.waitFor(() => expect(h.api.messages).toHaveBeenCalledTimes(2))
  h.wires[0].push(event(3, { type: "message", message: user("turn-1") }))
  h.wires[0].push(
    event(4, { type: "text_delta", message_id: "answer", text: "new delta" }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(4))
  refresh.resolve(
    snapshot({ cursor: 3, messages: [user("kept-prefix"), user("turn-1")] }),
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().messages).toHaveLength(3),
  )
  expect(h.client.getSnapshot().messages[2].content).toBe("new delta")
  expect(h.client.getSnapshot().cursor).toBe(4)
  expect(h.client.getSnapshot().historyVersion).toBe(1)
})

test("older pages cannot overwrite newer metadata or active state", async () => {
  const h = harness(
    snapshot({
      cursor: 8,
      messages: [{ ...user("current"), native_message_id: "fresh" }],
      active_turn: { turn_id: "turn-1", state: "running" },
      has_more: true,
      before: 5,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 99,
      messages: [
        user("older"),
        { ...user("current"), native_message_id: "stale" },
      ],
    }),
  )
  await h.client.loadOlder()
  expect(h.client.getSnapshot().cursor).toBe(8)
  expect(h.client.getSnapshot().activeTurn?.state).toBe("running")
  expect(h.client.getSnapshot().messages[1].native_message_id).toBe("fresh")
})

test("a bounded reconnect preserves the complete 250-row loaded history", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 200, messages: rows(1, 100) }),
  )
  await h.client.loadOlder()
  for (const message of rows(201, 250))
    h.wires[0].push(
      event(message.ordinal as number, {
        type: "message",
        turn_id: message.id,
        message,
      }),
    )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().messages).toHaveLength(250),
  )
  h.api.messages.mockResolvedValue(
    snapshot({
      cursor: 250,
      messages: rows(151, 250),
      has_more: true,
      before: 151,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  expect(h.client.getSnapshot().messages).toEqual(rows(1, 250))
  expect(h.client.getSnapshot()).toMatchObject({
    hasMore: false,
    before: null,
    historyRevision: 0,
  })
  await h.client.loadOlder()
  expect(h.api.messages).toHaveBeenCalledTimes(3)
})

test("three older pages remain ordered while live rows arrive during an in-flight page", async () => {
  const h = harness(
    snapshot({
      cursor: 400,
      messages: rows(301, 400),
      has_more: true,
      before: 301,
    }),
  )
  h.client.start()
  await h.ready()
  const page = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => page.promise)
  const loading = h.client.loadOlder()
  expect(h.client.loadOlder()).toBe(loading)
  expect(h.client.getSnapshot().loadingOlder).toBe(true)
  h.wires[0].push(
    event(401, {
      type: "message",
      turn_id: "row-401",
      message: rows(401, 401)[0],
    }),
  )
  h.wires[0].push(event(402, { type: "turn_started", state: "running" }))
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(402))
  page.resolve(
    snapshot({
      cursor: 999,
      messages: rows(201, 300),
      has_more: true,
      before: 201,
      active_turn: { turn_id: "stale", state: "accepted" },
    }),
  )
  await loading
  expect(h.client.getSnapshot()).toMatchObject({
    loadingOlder: false,
    cursor: 402,
    activeTurn: { turn_id: "turn-1", state: "running" },
  })
  h.api.messages.mockResolvedValueOnce(
    snapshot({ messages: rows(101, 200), has_more: true, before: 101 }),
  )
  await h.client.loadOlder()
  h.api.messages.mockResolvedValueOnce(snapshot({ messages: rows(1, 100) }))
  await h.client.loadOlder()
  expect(h.api.messages.mock.calls.map((call) => call[1])).toEqual([
    undefined,
    301,
    201,
    101,
  ])
  expect(h.client.getSnapshot().messages).toEqual(rows(1, 401))
  expect(h.client.getSnapshot()).toMatchObject({
    cursor: 402,
    hasMore: false,
    before: null,
    loadingOlder: false,
  })
})

test("a reconnect with a disjoint tail pages the missing middle before declaring history complete", async () => {
  const h = harness(snapshot({ cursor: 100, messages: rows(1, 100) }))
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 300,
      messages: rows(201, 300),
      has_more: true,
      before: 201,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  expect(h.client.getSnapshot()).toMatchObject({ hasMore: true, before: 201 })
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 300,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  await h.client.loadOlder()
  expect(h.client.getSnapshot().messages).toEqual(rows(1, 300))
  expect(h.client.getSnapshot()).toMatchObject({ hasMore: false, before: null })
})

test("an authoritative ordinal window removes absent rows only from its covered range", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 201,
      messages: rows(151, 200).filter((row) => row.ordinal !== 175),
      has_more: true,
      before: 151,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  expect(h.client.getSnapshot().messages).toEqual(
    rows(101, 200).filter((row) => row.ordinal !== 175),
  )
  expect(h.client.getSnapshot()).toMatchObject({ hasMore: true, before: 101 })
})

test("a reconnect revision removes cached branch pages and rejects their in-flight response", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  const page = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => page.promise)
  const loading = h.client.loadOlder()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 210,
      history_revision: 1,
      messages: rows(501, 510),
      has_more: true,
      before: 501,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  page.resolve(snapshot({ cursor: 210, messages: rows(1, 100) }))
  await loading
  expect(h.client.getSnapshot().messages).toEqual(rows(501, 510))
  expect(h.client.getSnapshot()).toMatchObject({
    historyRevision: 1,
    loadingOlder: false,
    hasMore: true,
    before: 501,
  })
})

test("a same-revision reconnect discards a stale in-flight page without corrupting its new cursor", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  const page = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => page.promise)
  const loading = h.client.loadOlder()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 250,
      messages: rows(151, 250),
      has_more: true,
      before: 151,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  page.resolve(snapshot({ cursor: 999, messages: rows(1, 100) }))
  await loading
  expect(h.client.getSnapshot().messages).toEqual(rows(101, 250))
  expect(h.client.getSnapshot()).toMatchObject({
    cursor: 250,
    hasMore: true,
    before: 101,
    loadingOlder: false,
  })
})

test("reset revisions reject stale pages and rebase live ordinal frames received before GET completes", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  const page = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => page.promise)
  const loading = h.client.loadOlder()
  const refresh = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => refresh.promise)
  h.wires[0].push(event(201, { type: "history_reset", history_revision: 1 }))
  await vi.waitFor(() => expect(h.api.messages).toHaveBeenCalledTimes(3))
  h.wires[0].push(
    event(202, {
      type: "text_delta",
      message_id: "fresh",
      ordinal: 501,
      text: "prefix",
    }),
  )
  h.wires[0].push(
    event(203, {
      type: "text_delta",
      message_id: "fresh",
      ordinal: 501,
      text: " suffix",
    }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(203))
  refresh.resolve(
    snapshot({
      cursor: 202,
      history_revision: 1,
      messages: [
        {
          id: "fresh",
          role: "assistant",
          turn_id: "turn-1",
          kind: "text",
          ordinal: 501,
          content: "prefix",
        },
      ],
    }),
  )
  page.resolve(snapshot({ cursor: 200, messages: rows(1, 100) }))
  await loading
  await vi.waitFor(() => expect(h.client.getSnapshot().loading).toBe(false))
  expect(h.client.getSnapshot().messages).toEqual([
    {
      id: "fresh",
      role: "assistant",
      turn_id: "turn-1",
      kind: "text",
      ordinal: 501,
      content: "prefix suffix",
    },
  ])
  expect(h.client.getSnapshot()).toMatchObject({
    historyRevision: 1,
    historyVersion: 1,
    cursor: 203,
    loadingOlder: false,
  })
})

test("a concurrent older-row delta is retained exactly once while a latest GET replaces its tail", async () => {
  const tool = {
    id: "older-tool",
    role: "assistant",
    kind: "text",
    turn_id: "turn-1",
    ordinal: 1,
    content: "original",
  }
  const h = harness(
    snapshot({ cursor: 200, messages: [tool, ...rows(2, 200)] }),
  )
  h.client.start()
  await h.ready()
  const refresh = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => refresh.promise)
  const sending = deferred<never>()
  h.api.send.mockImplementationOnce(() => sending.promise)
  const send = h.client
    .send("original", { turnId: "missing-ack" })
    .catch(() => {})
  sending.reject(new Error("lost ACK"))
  await vi.waitFor(() => expect(h.api.messages).toHaveBeenCalledTimes(2))
  h.wires[0].push(
    event(201, {
      type: "text_delta",
      message_id: "older-tool",
      ordinal: 1,
      text: " updated",
    }),
  )
  h.wires[0].push(
    event(202, {
      type: "text_delta",
      message_id: "new-answer",
      ordinal: 201,
      text: "new",
    }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(202))
  refresh.resolve(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  await send
  expect(h.client.getSnapshot().messages[0]).toMatchObject({
    id: "older-tool",
    content: "original updated",
    ordinal: 1,
  })
  expect(h.client.getSnapshot().messages.at(-1)).toMatchObject({
    id: "new-answer",
    content: "new",
    ordinal: 201,
  })
  expect(h.client.getSnapshot().messages).toHaveLength(201)
})

test("page errors survive unrelated SSE and retry the failed pagination cursor without resending", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockRejectedValueOnce(new Error("Older page unavailable"))
  await expect(h.client.loadOlder()).rejects.toThrow("Older page unavailable")
  h.wires[0].push({}, "connected")
  h.wires[0].push(
    event(201, {
      type: "message",
      turn_id: "row-201",
      message: rows(201, 201)[0],
    }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(201))
  expect(h.client.getSnapshot()).toMatchObject({
    historyError: "Older page unavailable",
    error: "Older page unavailable",
    loadingOlder: false,
    connectionError: null,
  })
  h.api.messages.mockResolvedValueOnce(snapshot({ messages: rows(1, 100) }))
  await h.client.retryHistory()
  expect(h.api.messages.mock.calls.map((call) => call[1])).toEqual([
    undefined,
    101,
    101,
  ])
  expect(h.client.getSnapshot().messages).toEqual(rows(1, 201))
  expect(h.client.getSnapshot()).toMatchObject({
    historyError: null,
    error: null,
    loadingOlder: false,
  })
  expect(h.api.send).not.toHaveBeenCalled()
})

test("history and connection successes preserve a command error until a command succeeds", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.answer.mockRejectedValueOnce(new Error("Question expired"))
  await expect(h.client.answer("question", { answers: {} })).rejects.toThrow(
    "Question expired",
  )
  h.api.messages.mockRejectedValueOnce(new Error("Page failed"))
  await expect(h.client.loadOlder()).rejects.toThrow("Page failed")
  h.wires[0].push({}, "connected")
  h.wires[0].push(event(201, { type: "turn_started", state: "running" }))
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(201))
  expect(h.client.getSnapshot()).toMatchObject({
    historyError: "Page failed",
    commandError: "Question expired",
    error: "Question expired",
  })
  h.api.messages.mockResolvedValueOnce(snapshot({ messages: rows(1, 100) }))
  await h.client.retryHistory()
  expect(h.client.getSnapshot()).toMatchObject({
    historyError: null,
    commandError: "Question expired",
    error: "Question expired",
  })
  await h.client.answer("question", { answers: { q: "retry" } })
  expect(h.client.getSnapshot()).toMatchObject({
    commandError: null,
    error: null,
  })
})

test("dismissing an inline edit error preserves a failed history page and its retry cursor", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.answer.mockRejectedValueOnce(new Error("Edit command failed"))
  await expect(h.client.answer("question", { answers: {} })).rejects.toThrow(
    "Edit command failed",
  )
  h.api.messages.mockRejectedValueOnce(new Error("Older page unavailable"))
  await expect(h.client.loadOlder()).rejects.toThrow("Older page unavailable")
  h.client.clearCommandError()
  expect(h.client.getSnapshot()).toMatchObject({
    commandError: null,
    historyError: "Older page unavailable",
    error: "Older page unavailable",
  })
  h.api.messages.mockResolvedValueOnce(snapshot({ messages: rows(1, 100) }))
  await h.client.retryHistory()
  expect(h.api.messages.mock.calls.map((call) => call[1])).toEqual([
    undefined,
    101,
    101,
  ])
  expect(h.client.getSnapshot().error).toBeNull()
  expect(h.api.send).not.toHaveBeenCalled()
})

test("connection retry restarts reads immediately and never repeats a model command", async () => {
  vi.useFakeTimers()
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  for (let count = 0; count < 20; count++) await Promise.resolve()
  h.wires[0].push({}, "connected")
  for (let count = 0; count < 20; count++) await Promise.resolve()
  h.api.messages.mockRejectedValueOnce(new Error("Older page failed"))
  await expect(h.client.loadOlder()).rejects.toThrow("Older page failed")
  h.wires[0].close()
  for (let count = 0; count < 20; count++) await Promise.resolve()
  expect(h.client.getSnapshot().connectionError).toContain(
    "connection interrupted",
  )
  h.client.retryConnection()
  for (let count = 0; count < 30; count++) await Promise.resolve()
  expect(h.wires).toHaveLength(2)
  h.wires[1].push({}, "connected")
  for (let count = 0; count < 20; count++) await Promise.resolve()
  expect(h.client.getSnapshot()).toMatchObject({
    connectionError: null,
    historyError: "Older page failed",
    error: "Older page failed",
  })
  expect(h.api.send).not.toHaveBeenCalled()
  expect(h.api.cancel).not.toHaveBeenCalled()
})

test("an authoritative SSE snapshot supersedes a pending latest GET and an obsolete page error", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  const page = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => page.promise)
  const loading = h.client.loadOlder()
  const latest = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => latest.promise)
  h.api.send.mockRejectedValueOnce(new Error("Lost ACK"))
  const sent = h.client.send("original", { turnId: "missing" }).catch(() => {})
  await vi.waitFor(() => expect(h.api.messages).toHaveBeenCalledTimes(3))
  h.wires[0].push(
    snapshot({ cursor: 205, history_revision: 1, messages: rows(501, 505) }),
    "snapshot",
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().historyRevision).toBe(1))
  page.reject(new Error("Obsolete page failed"))
  latest.resolve(snapshot({ cursor: 204, messages: rows(151, 200) }))
  await loading
  await sent
  expect(h.client.getSnapshot().messages).toEqual(rows(501, 505))
  expect(h.client.getSnapshot()).toMatchObject({
    historyRevision: 1,
    cursor: 205,
    loadingOlder: false,
    historyError: null,
    commandError: "Lost ACK",
  })
})

test("a failed initial history GET survives SSE confirmation and retries only that read", async () => {
  const h = harness()
  h.api.messages.mockRejectedValueOnce(new Error("History unavailable"))
  h.client.start()
  await h.ready()
  h.wires[0].push(
    event(1, {
      type: "text_delta",
      ordinal: 1,
      message_id: "answer",
      text: "live",
    }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(1))
  expect(h.client.getSnapshot()).toMatchObject({
    connected: true,
    historyError: "History unavailable",
    connectionError: null,
  })
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 1,
      messages: [
        {
          id: "answer",
          role: "assistant",
          ordinal: 1,
          turn_id: "turn-1",
          kind: "text",
          content: "live",
        },
      ],
    }),
  )
  await h.client.retryHistory()
  expect(h.client.getSnapshot()).toMatchObject({
    historyError: null,
    messages: [{ id: "answer", ordinal: 1, content: "live" }],
  })
  expect(h.api.messages.mock.calls.map((call) => call[1])).toEqual([
    undefined,
    undefined,
  ])
  expect(h.api.send).not.toHaveBeenCalled()
})

test("replayed covered events update retained old rows without duplicating the authoritative tail", async () => {
  const old = {
    id: "old-answer",
    role: "assistant",
    kind: "text",
    turn_id: "turn-1",
    ordinal: 1,
    content: "original",
  }
  const h = harness(snapshot({ cursor: 200, messages: [old, ...rows(2, 200)] }))
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 203,
      messages: [
        ...rows(104, 202),
        {
          id: "tail-answer",
          role: "assistant",
          kind: "text",
          turn_id: "turn-1",
          ordinal: 203,
          content: "full tail",
        },
      ],
      has_more: true,
      before: 104,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  h.wires[1].push(
    event(201, {
      type: "text_delta",
      message_id: "old-answer",
      ordinal: 1,
      text: " replayed",
    }),
  )
  h.wires[1].push(
    event(202, {
      type: "text_delta",
      message_id: "tail-answer",
      ordinal: 203,
      text: "must not duplicate snapshot",
    }),
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().messages[0].content).toBe(
      "original replayed",
    ),
  )
  expect(
    h.client.getSnapshot().messages.find((row) => row.id === "tail-answer")
      ?.content,
  ).toBe("full tail")
  expect(h.client.getSnapshot().cursor).toBe(203)
})

test("a historical row read at a newer cursor does not replay its already included delta", async () => {
  const answer = {
    id: "paged-answer",
    role: "assistant",
    kind: "text",
    turn_id: "turn-1",
    ordinal: 1,
    content: "prefix already included",
  }
  const nativeUser = { ...rows(2, 2)[0], native_message_id: "native-user-2" }
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 202, messages: [answer, nativeUser, ...rows(3, 100)] }),
  )
  await h.client.loadOlder()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 203,
      messages: rows(104, 203),
      has_more: true,
      before: 104,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  h.wires[1].push(
    event(201, {
      type: "text_delta",
      message_id: "paged-answer",
      ordinal: 1,
      text: "already included",
    }),
  )
  h.wires[1].push(
    event(202, {
      type: "user_anchor",
      turn_id: "row-2",
      ordinal: 2,
      native_message_id: "native-user-2",
    }),
  )
  h.wires[1].push(
    event(203, { type: "turn_finished", state: "completed", withdrawn: false }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().connected).toBe(true))
  expect(h.client.getSnapshot().messages.slice(0, 2)).toEqual([
    answer,
    nativeUser,
  ])
  expect(h.client.getSnapshot().cursor).toBe(203)
})

test("newly paged rows are not doubled when their already persisted deltas arrive on the live stream", async () => {
  const answer = {
    id: "paged-answer",
    role: "assistant",
    kind: "text",
    turn_id: "turn-1",
    ordinal: 1,
    content: "prefix already included",
  }
  const nativeUser = { ...rows(2, 2)[0], native_message_id: "native-user-2" }
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 202, messages: [answer, nativeUser, ...rows(3, 100)] }),
  )
  await h.client.loadOlder()
  expect(h.client.getSnapshot().cursor).toBe(200)
  h.wires[0].push(
    event(201, {
      type: "text_delta",
      message_id: "paged-answer",
      ordinal: 1,
      text: "already included",
    }),
  )
  h.wires[0].push(
    event(202, {
      type: "user_anchor",
      turn_id: "row-2",
      ordinal: 2,
      native_message_id: "native-user-2",
    }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(202))
  expect(h.client.getSnapshot().messages.slice(0, 2)).toEqual([
    answer,
    nativeUser,
  ])
})

test("retryHistory keeps the failed cursor even after reconnect opens a different history gap", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  h.api.messages.mockRejectedValueOnce(new Error("First page failed"))
  await expect(h.client.loadOlder()).rejects.toThrow("First page failed")
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 500,
      messages: rows(401, 500),
      has_more: true,
      before: 401,
    }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  expect(h.client.getSnapshot()).toMatchObject({
    before: 401,
    historyError: "First page failed",
  })
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 500,
      messages: rows(301, 400),
      has_more: true,
      before: 301,
    }),
  )
  await h.client.loadOlder()
  expect(h.client.getSnapshot()).toMatchObject({
    before: 301,
    historyError: "First page failed",
  })
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 500, messages: rows(1, 100) }),
  )
  await h.client.retryHistory()
  expect(h.api.messages.mock.calls.map((call) => call[1])).toEqual([
    undefined,
    101,
    undefined,
    401,
    101,
  ])
  expect(h.client.getSnapshot()).toMatchObject({
    hasMore: true,
    before: 301,
    historyError: null,
  })
  expect(h.client.getSnapshot().messages.map((row) => row.ordinal)).toEqual(
    [...rows(1, 200), ...rows(301, 500)].map((row) => row.ordinal),
  )
})

test("a stale page rejection after a reset cannot clear the new revision's in-flight loading state", async () => {
  const h = harness(
    snapshot({
      cursor: 200,
      messages: rows(101, 200),
      has_more: true,
      before: 101,
    }),
  )
  h.client.start()
  await h.ready()
  const oldPage = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => oldPage.promise)
  const oldLoading = h.client.loadOlder()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 201,
      history_revision: 1,
      messages: rows(501, 600),
      has_more: true,
      before: 501,
    }),
  )
  h.wires[0].push(event(201, { type: "history_reset", history_revision: 1 }))
  await vi.waitFor(() => expect(h.client.getSnapshot().before).toBe(501))
  const newPage = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => newPage.promise)
  const newLoading = h.client.loadOlder()
  oldPage.reject(new Error("Old revision page failed"))
  await oldLoading
  expect(h.client.getSnapshot()).toMatchObject({
    loadingOlder: true,
    historyError: null,
    historyRevision: 1,
  })
  newPage.resolve(
    snapshot({
      cursor: 201,
      history_revision: 1,
      messages: rows(401, 500),
      has_more: true,
      before: 401,
    }),
  )
  await newLoading
  expect(h.client.getSnapshot()).toMatchObject({
    loadingOlder: false,
    historyError: null,
    historyRevision: 1,
    before: 401,
  })
  expect(h.client.getSnapshot().messages).toEqual(rows(401, 600))
})

test("replayed terminal state also settles retained older tool rows", async () => {
  const h = harness(snapshot({ cursor: 10, has_more: true, before: 5 }))
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 10,
      messages: [
        {
          id: "older-tool",
          role: "assistant",
          turn_id: "turn-1",
          kind: "tool",
          status: "running",
        },
      ],
    }),
  )
  await h.client.loadOlder()
  h.api.messages.mockResolvedValue(
    snapshot({ cursor: 12, messages: [user("newer")] }),
  )
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  h.wires[1].push(
    event(11, { type: "turn_finished", state: "cancelled", withdrawn: false }),
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().messages[0].status).toBe("interrupted"),
  )
})

test("lower authoritative SSE cursor replaces the journal and paged history", async () => {
  const h = harness(snapshot({ cursor: 20, has_more: true, before: 5 }))
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 20, messages: [user("older")] }),
  )
  await h.client.loadOlder()
  h.wires[0].push(
    snapshot({ cursor: 2, messages: [user("restored")] }),
    "snapshot",
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(2))
  expect(h.client.getSnapshot().messages.map((message) => message.id)).toEqual([
    "restored",
  ])
})

test("late reads, commands and frames from a stopped scope never mutate it or call UI callbacks", async () => {
  const h = harness()
  const initial = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => initial.promise)
  const callback = vi.fn()
  h.client.start({ onEvent: callback, onWithdraw: callback })
  h.client.stop()
  initial.resolve(snapshot({ messages: [user("stale")] }))
  await Promise.resolve()
  await Promise.resolve()
  expect(h.client.getSnapshot().messages).toEqual([])
  expect(h.api.events).not.toHaveBeenCalled()
  expect(callback).not.toHaveBeenCalled()
})

test("send/cancel/answer preserve exact IDs, rejected commands never auto-retry", async () => {
  const h = harness(
    snapshot({ active_turn: { turn_id: "turn-1", state: "running" } }),
  )
  h.client.start()
  await h.ready()
  expect(
    await h.client.send(" raw text\n", {
      turnId: "explicit",
      replaceMessageId: "native:0",
    }),
  ).toEqual({ turn_id: "explicit", state: "accepted", created: true })
  expect(h.api.send).toHaveBeenCalledExactlyOnceWith(scope, " raw text\n", {
    turnId: "explicit",
    replaceMessageId: "native:0",
  })
  h.api.cancel.mockResolvedValueOnce({ cancelled: false })
  await h.client.cancel("turn-1")
  expect(h.client.getSnapshot().activeTurn?.state).toBe("running")
  await h.client.cancel("wrong-turn")
  expect(h.client.getSnapshot().activeTurn?.state).toBe("running")
  await h.client.cancel("turn-1")
  expect(h.client.getSnapshot().activeTurn?.state).toBe("cancelling")
  await h.client.answer("question", {
    answers: { "Pick one": "B" },
    approved: false,
  })
  expect(h.api.answer).toHaveBeenCalledExactlyOnceWith(scope, "question", {
    answers: { "Pick one": "B" },
    approved: false,
  })
  h.api.send.mockRejectedValueOnce({
    body: { detail: "Configure the research model before sending" },
  })
  await expect(
    h.client.send("again", { turnId: "failed" }),
  ).rejects.toMatchObject({ body: { detail: expect.any(String) } })
  expect(h.api.send).toHaveBeenCalledTimes(2)
  expect(h.client.getSnapshot().error).toBe(
    "Configure the research model before sending",
  )
})

test("legacy drafts retain exact text until a confirmed accepted turn", async () => {
  const h = harness(
    snapshot({
      legacy_draft: "  Original unsent draft\n中文",
      has_more: true,
      before: 5,
    }),
  )
  h.client.start()
  await h.ready()
  expect(h.client.getSnapshot().legacyDraft).toBe(
    "  Original unsent draft\n中文",
  )
  h.api.messages.mockResolvedValueOnce(
    snapshot({ legacy_draft: "older page must not replace draft" }),
  )
  await h.client.loadOlder()
  expect(h.client.getSnapshot().legacyDraft).toBe(
    "  Original unsent draft\n中文",
  )
  h.api.send.mockRejectedValueOnce(new Error("Configure model"))
  await expect(
    h.client.send("new text", { turnId: "rejected" }),
  ).rejects.toThrow("Configure model")
  expect(h.client.getSnapshot().legacyDraft).toBe(
    "  Original unsent draft\n中文",
  )
  await h.client.send("new text", { turnId: "accepted" })
  expect(h.client.getSnapshot().legacyDraft).toBeNull()
  expect(h.client.getSnapshot().messages).toEqual([])
  const state = reduceAgentEvent(
    { ...initialAgentBridgeState(scope.sessionId), legacyDraft: "other tab" },
    event(1, { type: "turn_started", state: "accepted" }),
  )
  expect(state.legacyDraft).toBeNull()
})

test("late accepted HTTP response cannot resurrect a completed or withdrawn turn", async () => {
  const h = harness()
  h.client.start()
  await h.ready()
  const response = deferred<{
    turn_id: string
    state: string
    created: boolean
  }>()
  h.api.send.mockImplementationOnce(() => response.promise)
  const sent = h.client.send("text", { turnId: "turn-1" })
  h.wires[0].push(event(1, { type: "turn_started", state: "accepted" }))
  h.wires[0].push(
    event(2, {
      type: "turn_finished",
      state: "cancelled",
      withdrawn: true,
      withdrawn_text: "text",
    }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(2))
  response.resolve({ turn_id: "turn-1", state: "accepted", created: true })
  await sent
  expect(h.client.getSnapshot().activeTurn).toBeNull()
})

test("a lost HTTP acknowledgement resolves from the exact accepted SSE user row", async () => {
  const h = harness()
  h.client.start()
  await h.ready()
  const response = deferred<never>()
  h.api.send.mockImplementationOnce(() => response.promise)
  const sending = h.client.send("original", { turnId: "turn-1" })
  const outcome = sending.then(
    (accepted) => ({ accepted }),
    (error) => ({ error }),
  )
  h.wires[0].push(
    event(1, { type: "message", message: user("turn-1", "original") }),
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().messages).toHaveLength(1),
  )
  response.reject(new TypeError("HTTP acknowledgement lost"))
  expect(await outcome).toEqual({
    accepted: { turn_id: "turn-1", state: "accepted", created: false },
  })
  expect(h.client.getSnapshot().messages).toHaveLength(1)
  expect(h.client.getSnapshot().error).toBeNull()
  expect(h.api.messages).toHaveBeenCalledTimes(1)
  expect(h.api.send).toHaveBeenCalledTimes(1)
})

test.each([
  400, 401, 403, 409, 422, 429,
])("an explicit %s refusal cannot be mistaken for an earlier accepted command with the same ID", async (status) => {
  const persisted = snapshot({
    history_revision: 7,
    messages: [user("turn-1", "Original accepted text")],
  })
  const h = harness(persisted)
  h.client.start()
  await h.ready()
  const refusal = {
    status,
    message: "The submitted command was refused",
    body: { detail: "Turn ID belongs to a different edit command" },
  }
  h.api.send.mockRejectedValueOnce(refusal)
  await expect(
    h.client.send("Different text", {
      turnId: "turn-1",
      replaceMessageId: "another-message",
      expectedHistoryRevision: 3,
    }),
  ).rejects.toBe(refusal)
  expect(h.api.send).toHaveBeenCalledTimes(1)
  expect(h.api.messages).toHaveBeenCalledTimes(status === 409 ? 2 : 1)
  expect(h.client.getSnapshot().activeTurn).toBeNull()
  expect(h.client.getSnapshot().messages[0].content).toBe(
    "Original accepted text",
  )
})

test("a lost HTTP acknowledgement resolves from an exact active SSE turn", async () => {
  const h = harness()
  h.client.start()
  await h.ready()
  const response = deferred<never>()
  h.api.send.mockImplementationOnce(() => response.promise)
  const outcome = h.client.send("original", { turnId: "turn-1" }).then(
    (accepted) => ({ accepted }),
    (error) => ({ error }),
  )
  h.wires[0].push(event(1, { type: "turn_started", state: "running" }))
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().activeTurn?.state).toBe("running"),
  )
  response.reject(new TypeError("HTTP acknowledgement lost"))
  expect(await outcome).toEqual({
    accepted: { turn_id: "turn-1", state: "running", created: false },
  })
  expect(h.client.getSnapshot().error).toBeNull()
  expect(h.api.messages).toHaveBeenCalledTimes(1)
})

test.each([
  "completed",
  "failed",
  "cancelled",
])("lost acknowledgement preserves an already delivered %s terminal state", async (state) => {
  const h = harness()
  const onEvent = vi.fn()
  const onWithdraw = vi.fn()
  h.client.start({ onEvent, onWithdraw })
  await h.ready()
  const response = deferred<never>()
  h.api.send.mockImplementationOnce(() => response.promise)
  const outcome = h.client.send("original", { turnId: "turn-1" }).then(
    (accepted) => ({ accepted }),
    (error) => ({ error }),
  )
  h.wires[0].push(
    event(1, {
      type: "turn_finished",
      state,
      withdrawn: state === "cancelled",
      ...(state === "cancelled" ? { withdrawn_text: "original" } : {}),
    }),
  )
  await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce())
  response.reject(new TypeError("HTTP acknowledgement lost"))
  expect(await outcome).toEqual({
    accepted: { turn_id: "turn-1", state, created: false },
  })
  expect(h.client.getSnapshot().activeTurn).toBeNull()
  expect(h.client.getSnapshot().error).toBeNull()
  expect(onEvent).toHaveBeenCalledOnce()
  expect(onWithdraw).toHaveBeenCalledTimes(state === "cancelled" ? 1 : 0)
  expect(h.api.messages).toHaveBeenCalledTimes(1)
})

test("lost acknowledgement makes one read-only snapshot check and accepts an exact persisted turn", async () => {
  const h = harness()
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({
      cursor: 3,
      messages: [user("turn-1", "original")],
      active_turn: { turn_id: "turn-1", state: "running" },
    }),
  )
  h.api.send.mockRejectedValueOnce(new TypeError("HTTP acknowledgement lost"))
  await expect(
    h.client.send("original", { turnId: "turn-1" }),
  ).resolves.toEqual({ turn_id: "turn-1", state: "running", created: false })
  expect(h.api.messages).toHaveBeenCalledTimes(2)
  expect(h.api.send).toHaveBeenCalledTimes(1)
  expect(h.client.getSnapshot().activeTurn?.turn_id).toBe("turn-1")
  expect(h.client.getSnapshot().error).toBeNull()
  h.wires[0].push(
    event(1, { type: "message", message: user("turn-1", "original") }),
  )
  await Promise.resolve()
  expect(h.client.getSnapshot().messages).toHaveLength(1)
})

test("a snapshot user row proves acceptance without resurrecting a finished turn", async () => {
  const h = harness()
  h.client.start()
  await h.ready()
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 3, messages: [user("turn-1", "original")] }),
  )
  h.api.send.mockRejectedValueOnce(new TypeError("HTTP acknowledgement lost"))
  await expect(
    h.client.send("original", { turnId: "turn-1" }),
  ).resolves.toMatchObject({ turn_id: "turn-1", created: false })
  expect(h.client.getSnapshot().activeTurn).toBeNull()
  expect(h.api.send).toHaveBeenCalledTimes(1)
})

test.each([
  "different-turn",
  "wrong-session",
  "read-error",
])("an unknown send failure preserves its original error after one %s check", async (check) => {
  const h = harness()
  h.client.start()
  await h.ready()
  const original = new TypeError("Original send error")
  h.api.send.mockRejectedValueOnce(original)
  if (check === "read-error")
    h.api.messages.mockRejectedValueOnce(new Error("Follow-up read failed"))
  else
    h.api.messages.mockResolvedValueOnce(
      snapshot({
        cursor: 1,
        session_id:
          check === "wrong-session" ? "other-session" : scope.sessionId,
        messages: [
          user(
            check === "wrong-session" ? "turn-1" : "different-turn",
            "same text",
          ),
        ],
      }),
    )
  await expect(h.client.send("same text", { turnId: "turn-1" })).rejects.toBe(
    original,
  )
  expect(h.client.getSnapshot().error).toBe(original.message)
  expect(h.api.messages).toHaveBeenCalledTimes(2)
  expect(h.api.send).toHaveBeenCalledExactlyOnceWith(scope, "same text", {
    turnId: "turn-1",
  })
})

test("generated command client and authenticated SSE receive the public wire contract", async () => {
  const stream = wire()
  vi.spyOn(Llm4AdAgentBridgeService, "getAgentMessages").mockResolvedValue(
    snapshot({ cursor: 7 }),
  )
  const send = vi
    .spyOn(Llm4AdAgentBridgeService, "sendAgentTurn")
    .mockResolvedValue({ turn_id: "stable", state: "accepted", created: false })
  const cancel = vi
    .spyOn(Llm4AdAgentBridgeService, "cancelAgentTurn")
    .mockResolvedValue({ cancelled: true })
  const answer = vi
    .spyOn(Llm4AdAgentBridgeService, "answerAgentInteraction")
    .mockResolvedValue({ answered: true })
  const fetch = vi.fn(async () => stream.response)
  vi.stubGlobal("fetch", fetch)
  localStorage.setItem("access_token", "jwt-token")
  const client = new AgentBridgeClient(scope)
  stopped.push(client)
  client.start()
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(fetch.mock.calls[0][0]).toBe(agentEventsUrl(scope, 7))
  const init = (fetch.mock.calls as unknown as [string, RequestInit][])[0][1]
  expect(new Headers(init.headers).get("Authorization")).toBe(
    "Bearer jwt-token",
  )
  expect(init.signal).toBeInstanceOf(AbortSignal)
  expect(init).not.toHaveProperty("timeout")
  await client.send("literal", {
    turnId: "stable",
    replaceMessageId: "message:0",
  })
  await client.cancel("stable")
  await client.answer("question-id", {
    answers: { q: "answer" },
    approved: false,
  })
  expect(send).toHaveBeenCalledExactlyOnceWith({
    ...scope,
    requestBody: {
      text: "literal",
      turn_id: "stable",
      replace_message_id: "message:0",
    },
  })
  expect(cancel).toHaveBeenCalledExactlyOnceWith({
    ...scope,
    requestBody: { turn_id: "stable" },
  })
  expect(answer).toHaveBeenCalledExactlyOnceWith({
    ...scope,
    interactionId: "question-id",
    requestBody: { answers: { q: "answer" }, approved: false },
  })
})

test("event URL encodes a session query without losing plus or equals characters", () => {
  const oldBase = OpenAPI.BASE
  OpenAPI.BASE = "https://api.example.test"
  try {
    const url = new URL(
      agentEventsUrl(
        { workspaceId: "workspace/id", sessionId: "native+id=1" },
        0,
      ),
    )
    expect(url.pathname).toContain("workspace%2Fid")
    expect(url.searchParams.get("session_id")).toBe("native+id=1")
    expect(url.searchParams.get("after")).toBe("0")
  } finally {
    OpenAPI.BASE = oldBase
  }
})

test("runtime progress snapshot preserves verified facts only for its active turn", () => {
  const progress = runtimeProgress({
    phase: "retrying",
    retry_attempt: 2,
    max_retries: 6,
    retry_delay_ms: 3000,
    http_status: 503,
  })
  const active = { turn_id: "turn-1", state: "running" }
  expect(
    parseAgentSnapshot(
      snapshot({ active_turn: active, runtime_status: progress }),
    ).runtime_status,
  ).toEqual(progress)
  for (const activeTurn of [
    null,
    { turn_id: "newer-turn", state: "running" },
    { turn_id: "turn-1", state: "cancelling" },
  ]) {
    expect(
      parseAgentSnapshot(
        snapshot({ active_turn: activeTurn, runtime_status: progress }),
      ).runtime_status,
    ).toBeNull()
  }
  expect(
    parseAgentSnapshot(snapshot({ active_turn: active })).runtime_status,
  ).toBeNull()
  const parsed = parseAgentSnapshot({
    ...snapshot({ active_turn: active }),
    runtime_status: {
      ...progress,
      profile: { api_key: "not-public-progress" },
      message: "raw private initialization",
      retry_attempt: false,
      max_retries: -1,
      retry_delay_ms: "3000",
      http_status: 700,
    },
  }).runtime_status
  expect(parsed).toEqual(runtimeProgress({ phase: "retrying" }))
  expect(
    parseAgentSnapshot({
      ...snapshot({ active_turn: active }),
      runtime_status: { ...progress, phase: "future-phase" },
    }).runtime_status,
  ).toBeNull()
})

test("runtime progress uses the shared event cursor without creating transcript rows", () => {
  let state = reduceAgentEvent(
    initialAgentBridgeState(scope.sessionId),
    event(1, { type: "turn_started", state: "accepted" }),
  )
  const progress = runtimeProgress({ phase: "initializing", source: "runtime" })
  const parsed = parseAgentEvent(
    event(2, { type: "runtime_status", runtime_status: progress }),
  )
  expect(parsed).not.toBeNull()
  state = reduceAgentEvent(state, parsed!)
  expect(state.runtimeStatus).toEqual(progress)
  expect(state.messages).toEqual([])
  expect(state.interactions).toEqual([])
  expect(state.cursor).toBe(2)
  expect(state.activeTurn?.state).toBe("accepted")
  expect(
    parseAgentEvent(
      event(3, {
        type: "runtime_status",
        runtime_status: runtimeProgress({ turn_id: "wrong-turn" }),
      }),
    ),
  ).toBeNull()
})

test("runtime progress cannot survive cancellation or override a newer turn", () => {
  let state = reduceAgentEvent(
    initialAgentBridgeState(scope.sessionId),
    event(1, { type: "turn_started", state: "running" }),
  )
  state = reduceAgentEvent(
    state,
    event(2, { type: "runtime_status", runtime_status: runtimeProgress() }),
  )
  state = reduceAgentEvent(state, event(3, { type: "turn_cancelling" }))
  expect(state.runtimeStatus).toBeNull()
  state = reduceAgentEvent(
    state,
    event(4, {
      type: "runtime_status",
      runtime_status: runtimeProgress({ phase: "retrying" }),
    }),
  )
  expect(state.runtimeStatus).toBeNull()
  state = reduceAgentEvent(
    state,
    event(5, { type: "turn_finished", state: "cancelled", withdrawn: true }),
  )
  state = reduceAgentEvent(
    state,
    event(6, { type: "runtime_status", runtime_status: runtimeProgress() }),
  )
  expect(state.activeTurn).toBeNull()
  expect(state.runtimeStatus).toBeNull()
  state = reduceAgentEvent(
    state,
    event(7, { type: "turn_started", state: "running", turn_id: "new-turn" }),
  )
  const current = runtimeProgress({
    turn_id: "new-turn",
    phase: "tool_running",
    tool_name: "Read",
  })
  state = reduceAgentEvent(
    state,
    event(8, {
      type: "runtime_status",
      turn_id: "new-turn",
      runtime_status: current,
    }),
  )
  state = reduceAgentEvent(
    state,
    event(9, { type: "runtime_status", runtime_status: runtimeProgress() }),
  )
  state = reduceAgentEvent(
    state,
    event(10, { type: "turn_finished", state: "failed", withdrawn: false }),
  )
  expect(state.runtimeStatus).toEqual(current)
  expect(state.activeTurn?.turn_id).toBe("new-turn")
  state = reduceAgentEvent(
    state,
    event(11, { type: "history_reset", history_revision: 1 }),
  )
  expect(state.runtimeStatus).toBeNull()
})

test("runtime progress restores on reconnect without sending a prompt or growing history", async () => {
  const h = harness(
    snapshot({
      active_turn: { turn_id: "turn-1", state: "running" },
      runtime_status: runtimeProgress({ phase: "compacting" }),
    }),
  )
  h.client.start()
  await h.ready()
  expect(h.client.getSnapshot().runtimeStatus?.phase).toBe("compacting")
  h.wires[0].push(
    event(1, {
      type: "runtime_status",
      runtime_status: runtimeProgress({ phase: "retrying", retry_attempt: 2 }),
    }),
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().runtimeStatus?.phase).toBe("retrying"),
  )
  expect(h.client.getSnapshot().messages).toEqual([])
  expect(h.api.send).not.toHaveBeenCalled()
  h.wires[0].close()
  await vi.waitFor(() => expect(h.wires).toHaveLength(2))
  h.wires[1].push(
    snapshot({
      cursor: 1,
      active_turn: { turn_id: "turn-1", state: "running" },
      runtime_status: runtimeProgress(),
    }),
    "snapshot",
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().runtimeStatus?.phase).toBe("waiting_model"),
  )
  expect(h.api.send).not.toHaveBeenCalled()
  h.wires[1].push(
    event(2, { type: "turn_finished", state: "completed", withdrawn: false }),
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().activeTurn).toBeNull())
  expect(h.client.getSnapshot().runtimeStatus).toBeNull()
})

test("runtime progress received during a history refresh wins over the older snapshot", async () => {
  const h = harness(
    snapshot({
      active_turn: { turn_id: "turn-1", state: "running" },
      runtime_status: runtimeProgress(),
    }),
  )
  h.client.start()
  await h.ready()
  const pending = deferred<AgentSnapshot>()
  h.api.messages.mockImplementationOnce(() => pending.promise)
  const refresh = h.client.retryHistory()
  h.wires[0].push(
    event(1, {
      type: "runtime_status",
      runtime_status: runtimeProgress({ phase: "thinking" }),
    }),
  )
  await vi.waitFor(() =>
    expect(h.client.getSnapshot().runtimeStatus?.phase).toBe("thinking"),
  )
  pending.resolve(
    snapshot({
      active_turn: { turn_id: "turn-1", state: "running" },
      runtime_status: runtimeProgress({
        phase: "initializing",
        source: "runtime",
      }),
    }),
  )
  await refresh
  expect(h.client.getSnapshot().runtimeStatus?.phase).toBe("thinking")
  expect(h.api.send).not.toHaveBeenCalled()
})

test("runtime progress preserves fractional official retry delay and an index above the retry budget", () => {
  const progress = runtimeProgress({
    phase: "retrying",
    retry_attempt: 7,
    max_retries: 6,
    retry_delay_ms: 1234.567,
  })
  expect(
    parseAgentSnapshot(
      snapshot({
        active_turn: { turn_id: "turn-1", state: "running" },
        runtime_status: progress,
      }),
    ).runtime_status,
  ).toEqual(progress)
  for (const delay of [Number.NaN, Number.POSITIVE_INFINITY, -1, true]) {
    const parsed = parseAgentSnapshot({
      ...snapshot({ active_turn: { turn_id: "turn-1", state: "running" } }),
      runtime_status: { ...progress, retry_delay_ms: delay },
    }).runtime_status
    expect(parsed?.phase).toBe("retrying")
    expect(parsed?.retry_delay_ms).toBeUndefined()
  }
})

test("a revision-zero snapshot repairs a failed latest read, a handshake cannot", async () => {
  const h = harness()
  h.api.messages.mockRejectedValueOnce(new Error("initial GET failed"))
  h.client.start()
  await h.ready()
  expect(h.client.getSnapshot().historyError).toBe("initial GET failed")
  h.wires[0].push(
    snapshot({ cursor: 12, history_revision: 0, messages: rows(1, 2) }),
    "snapshot",
  )
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(12))
  expect(h.client.getSnapshot().historyError).toBeNull()
  await h.client.retryHistory()
  expect(h.api.messages).toHaveBeenCalledTimes(1)
})

test("a valid snapshot does not discard a failed earlier-page cursor", async () => {
  const initial = snapshot({
    cursor: 205,
    messages: rows(101, 200),
    before: 101,
    has_more: true,
  })
  const h = harness(initial)
  h.client.start()
  await h.ready()
  h.api.messages.mockRejectedValueOnce(new Error("page failed"))
  await expect(h.client.loadOlder()).rejects.toThrow("page failed")
  h.wires[0].push({ ...initial, cursor: 206 }, "snapshot")
  await vi.waitFor(() => expect(h.client.getSnapshot().cursor).toBe(206))
  expect(h.client.getSnapshot().historyError).toBe("page failed")
  h.api.messages.mockResolvedValueOnce(
    snapshot({ cursor: 206, messages: rows(1, 100) }),
  )
  await h.client.retryHistory()
  expect(h.api.messages.mock.calls.at(-1)?.[1]).toBe(101)
  expect(h.client.getSnapshot().historyError).toBeNull()
})
