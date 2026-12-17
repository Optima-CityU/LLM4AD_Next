import { act, createElement, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { Llm4AdAgentBridgeService } from "../src/client"
import {
  type UseAgentBridgeOptions,
  useAgentBridge,
} from "../src/hooks/useAgentBridge"

type Bridge = ReturnType<typeof useAgentBridge>
let current: Bridge
let root: Root
let host: HTMLDivElement
const wires: ReturnType<typeof wire>[] = []

const snapshot = (sessionId: string, patch: Record<string, unknown> = {}) => ({
  session_id: sessionId,
  messages: [],
  active_turn: null,
  interactions: [],
  cursor: 0,
  history_revision: 0,
  has_more: false,
  before: null,
  ...patch,
})
function wire() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value
    },
    cancel,
  })
  return {
    response: new Response(stream, {
      headers: { "Content-Type": "text/event-stream" },
    }),
    cancel,
    push(data: unknown, event = "agent") {
      controller.enqueue(
        new TextEncoder().encode(
          `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        ),
      )
    },
  }
}
function View(options: UseAgentBridgeOptions) {
  current = useAgentBridge(options)
  return createElement(
    "output",
    null,
    current.messages.map((message) => message.id).join(","),
  )
}
const options = (
  patch: Partial<UseAgentBridgeOptions> = {},
): UseAgentBridgeOptions => ({
  workspaceId: "workspace-a",
  sessionId: "session-a",
  enabled: true,
  ...patch,
})
async function flush() {
  await act(async () => {
    for (let count = 0; count < 20; count++) await Promise.resolve()
  })
}
async function render(value = options(), strict = false) {
  await act(async () =>
    root.render(
      strict
        ? createElement(StrictMode, null, createElement(View, value))
        : createElement(View, value),
    ),
  )
  await flush()
}
const event = (seq: number, payload: Record<string, unknown> = {}) => ({
  seq,
  session_id: "session-a",
  turn_id: "turn-a",
  timestamp: "2026-12-07T00:00:00Z",
  ...payload,
})

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  wires.length = 0
  localStorage.clear()
  vi.spyOn(Llm4AdAgentBridgeService, "getAgentMessages").mockImplementation(
    async ({ sessionId }) => snapshot(sessionId) as never,
  )
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const stream = wire()
      wires.push(stream)
      return stream.response
    }),
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test("disabled or unallocated hooks do not fetch, and history loads without a configured model", async () => {
  await render(options({ enabled: false }))
  expect(current.loading).toBe(false)
  expect(current.hasMessages).toBe(false)
  expect(Llm4AdAgentBridgeService.getAgentMessages).not.toHaveBeenCalled()
  await render(options({ sessionId: null }))
  expect(fetch).not.toHaveBeenCalled()
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockResolvedValueOnce(
    snapshot("session-a", {
      messages: [
        {
          id: "saved-tool",
          role: "tool",
          kind: "tool_result",
          content: [{ type: "text", text: "saved" }],
        },
      ],
    }) as never,
  )
  await render()
  expect(current.loading).toBe(false)
  expect(current.hasMessages).toBe(true)
  expect(current.messages[0].id).toBe("saved-tool")
  expect(fetch).toHaveBeenCalledTimes(1)
})

test("legacyDraft is exposed as data alongside empty authoritative history", async () => {
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockResolvedValueOnce(
    snapshot("session-a", { legacy_draft: "  Saved unsent draft\n" }) as never,
  )
  await render()
  expect(current.legacyDraft).toBe("  Saved unsent draft\n")
  expect(current.messages).toEqual([])
  expect(current.hasMessages).toBe(false)
  await render(options({ enabled: false }))
  expect(current.legacyDraft).toBeNull()
})

test("a saved native failure remains conversation history without claiming current activity", async () => {
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockResolvedValueOnce(
    snapshot("session-a", {
      messages: [
        {
          id: "old-failure",
          role: "assistant",
          kind: "error",
          content: "API Error: Unable to connect to API (ECONNRESET)",
          error_detail: {
            code: "connection_reset",
            source: "provider",
            historical: true,
            technical_detail:
              "API Error: Unable to connect to API (ECONNRESET)",
          },
        },
      ],
    }) as never,
  )
  await render()
  expect(current.loading).toBe(false)
  expect(current.hasMessages).toBe(true)
  expect(current.activeTurn).toBeNull()
  expect(current.commandError).toBeNull()
  expect(current.messages[0].error_detail?.historical).toBe(true)
})

test("pending old project snapshots and errors cannot overwrite the new conversation", async () => {
  let release!: (value: unknown) => void
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      }) as never,
  )
  await render()
  expect(current.loading).toBe(true)
  await render(options({ workspaceId: "workspace-b", sessionId: "session-b" }))
  expect(current.messages).toEqual([])
  await act(async () =>
    release(
      snapshot("session-a", {
        messages: [{ id: "stale", role: "user", content: "old" }],
      }),
    ),
  )
  await flush()
  expect(current.messages).toEqual([])
  expect(current.error).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain("workspace-b")
})

test("workspace switch aborts its reader without cancelling the SDK turn", async () => {
  const cancel = vi.spyOn(Llm4AdAgentBridgeService, "cancelAgentTurn")
  await render()
  await act(async () => wires[0].push({}, "connected"))
  await render(options({ workspaceId: "workspace-b", sessionId: "session-b" }))
  await flush()
  expect(wires[0].cancel).toHaveBeenCalledOnce()
  expect(current.connected).toBe(false)
  expect(cancel).not.toHaveBeenCalled()
  const init = vi.mocked(fetch).mock.calls[0][1]
  expect(init?.signal?.aborted).toBe(true)
})

test("reenabling the same conversation waits for its new stream confirmation", async () => {
  await render()
  await act(async () => wires[0].push({}, "connected"))
  await flush()
  expect(current.connected).toBe(true)
  await render(options({ enabled: false }))
  expect(current.connected).toBe(false)
  await render()
  expect(wires).toHaveLength(2)
  expect(current.connected).toBe(false)
  await act(async () => wires[1].push({}, "connected"))
  await flush()
  expect(current.connected).toBe(true)
})

test("callback updates do not reconnect; duplicate withdrawals call the latest callback once", async () => {
  const oldEvent = vi.fn()
  const latestEvent = vi.fn()
  const withdrawal = vi.fn()
  await render(options({ onEvent: oldEvent }))
  await render(options({ onEvent: latestEvent, onWithdraw: withdrawal }))
  await act(async () => {
    wires[0].push({}, "connected")
    const terminal = event(1, {
      type: "turn_finished",
      state: "cancelled",
      withdrawn: true,
      withdrawn_text: "Original text",
    })
    wires[0].push(terminal)
    wires[0].push(terminal)
  })
  await flush()
  expect(oldEvent).not.toHaveBeenCalled()
  expect(latestEvent).toHaveBeenCalledOnce()
  expect(withdrawal).toHaveBeenCalledExactlyOnceWith("turn-a", "Original text")
  expect(fetch).toHaveBeenCalledOnce()
})

test("slow SDK work remains active while the HTTP stream stays idle for ten minutes", async () => {
  vi.useFakeTimers()
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockResolvedValueOnce(
    snapshot("session-a", {
      active_turn: { turn_id: "slow-turn", state: "running" },
    }) as never,
  )
  const cancel = vi.spyOn(Llm4AdAgentBridgeService, "cancelAgentTurn")
  await render()
  await act(async () => wires[0].push({}, "connected"))
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60 * 1000))
  expect(current.connected).toBe(true)
  expect(current.activeTurn?.turn_id).toBe("slow-turn")
  expect(current.error).toBeNull()
  expect(cancel).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledOnce()
})

test("StrictMode cleanup restarts the subscription without accepting an obsolete bootstrap", async () => {
  await render(options(), true)
  expect(wires).toHaveLength(1)
  await act(async () =>
    wires[0].push(
      event(1, {
        type: "message",
        message: { id: "saved", role: "user", content: "exact" },
      }),
    ),
  )
  await flush()
  expect(current.messages.map((message) => message.id)).toEqual(["saved"])
  expect(current.error).toBeNull()
})

test("a late rejected send from the previous project cannot set the viewed project's error", async () => {
  let reject!: (error: unknown) => void
  vi.spyOn(Llm4AdAgentBridgeService, "sendAgentTurn").mockImplementationOnce(
    () =>
      new Promise((_resolve, no) => {
        reject = no
      }) as never,
  )
  await render()
  const sending = current
    .send("old send", { turnId: "old-turn" })
    .catch((error) => error)
  await render(options({ workspaceId: "workspace-b", sessionId: "session-b" }))
  await act(async () => reject(new Error("Old request failed")))
  await sending
  await flush()
  expect(current.error).toBeNull()
  expect(current.activeTurn).toBeNull()
})

test("the hook exposes scoped paging state, a failed-cursor retry and independent errors", async () => {
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockResolvedValueOnce(
    snapshot("session-a", {
      history_revision: 3,
      cursor: 200,
      messages: [{ id: "current", role: "user", ordinal: 200 }],
      has_more: true,
      before: 200,
    }) as never,
  )
  await render()
  expect(current.historyRevision).toBe(3)
  let reject!: (error: unknown) => void
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockImplementationOnce(
    () =>
      new Promise((_resolve, no) => {
        reject = no
      }) as never,
  )
  let loading!: Promise<void>
  await act(async () => {
    loading = current.loadOlder()
  })
  expect(current.loadingOlder).toBe(true)
  const failed = loading.catch(() => {})
  await act(async () => reject(new Error("Page unavailable")))
  await failed
  await flush()
  expect(current.loadingOlder).toBe(false)
  expect(current.historyError).toBe("Page unavailable")
  await act(async () => wires[0].push({}, "connected"))
  expect(current.historyError).toBe("Page unavailable")
  expect(current.connectionError).toBeNull()
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockResolvedValueOnce(
    snapshot("session-a", {
      history_revision: 3,
      cursor: 201,
      messages: [{ id: "older", role: "user", ordinal: 1 }],
    }) as never,
  )
  await act(async () => current.retryHistory())
  expect(current.historyError).toBeNull()
  expect(current.messages.map((message) => message.id)).toEqual([
    "older",
    "current",
  ])
  expect(
    vi
      .mocked(Llm4AdAgentBridgeService.getAgentMessages)
      .mock.calls.map(([args]) => args.before),
  ).toEqual([undefined, 200, 200])
  expect(current.retryConnection).toBeTypeOf("function")
  await render(options({ workspaceId: "workspace-b", sessionId: "session-b" }))
  expect(current.historyRevision).toBe(0)
  expect(current.loadingOlder).toBe(false)
  expect(current.historyError).toBeNull()
  expect(current.commandError).toBeNull()
})

test("the hook keeps command errors across stream messages and retains clearError compatibility", async () => {
  await render()
  vi.spyOn(
    Llm4AdAgentBridgeService,
    "answerAgentInteraction",
  ).mockRejectedValueOnce(new Error("Question expired"))
  await act(async () => {
    await current.answer("question", { answers: {} }).catch(() => {})
  })
  expect(current.commandError).toBe("Question expired")
  await act(async () => {
    wires[0].push(
      event(1, {
        type: "message",
        ordinal: 1,
        message: { id: "saved", role: "user", ordinal: 1 },
      }),
    )
  })
  await flush()
  expect(current.error).toBe("Question expired")
  expect(current.commandError).toBe("Question expired")
  await act(async () => current.clearError())
  expect(current.error).toBeNull()
  expect(current.commandError).toBeNull()
})

test("runtime progress is restored as activity without inventing history and clears on workspace switch", async () => {
  vi.mocked(Llm4AdAgentBridgeService.getAgentMessages).mockImplementation(
    async ({ sessionId }) =>
      snapshot(
        sessionId,
        sessionId === "session-a"
          ? {
              active_turn: { turn_id: "turn-a", state: "running" },
              runtime_status: {
                turn_id: "turn-a",
                phase: "waiting_model",
                source: "sdk",
                updated_at: "2026-12-08T03:30:00Z",
              },
            }
          : {},
      ) as never,
  )
  await render()
  expect(current.runtimeStatus?.phase).toBe("waiting_model")
  expect(current.hasMessages).toBe(false)
  expect(current.messages).toEqual([])
  await act(async () =>
    wires[0].push(
      event(1, {
        type: "runtime_status",
        runtime_status: {
          turn_id: "turn-a",
          phase: "retrying",
          source: "sdk",
          updated_at: "2026-12-08T03:31:00Z",
          retry_attempt: 2,
        },
      }),
    ),
  )
  expect(current.runtimeStatus?.retry_attempt).toBe(2)
  await render(options({ workspaceId: "workspace-b", sessionId: "session-b" }))
  expect(current.runtimeStatus).toBeNull()
  expect(current.activeTurn).toBeNull()
  await render(options({ enabled: false }))
  expect(current.runtimeStatus).toBeNull()
})
