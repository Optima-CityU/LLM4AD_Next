import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import {
  type AgentBridgeCallbacks,
  AgentBridgeClient,
  type AgentBridgeState,
  initialAgentBridgeState,
} from "../lib/agentBridge"

export interface UseAgentBridgeOptions extends AgentBridgeCallbacks {
  workspaceId: string | null | undefined
  sessionId: string | null | undefined
  enabled: boolean
}

/** Subscribe to one native agent conversation without owning its composer. */
export function useAgentBridge({
  workspaceId,
  sessionId,
  enabled,
  onEvent,
  onWithdraw,
}: UseAgentBridgeOptions) {
  const bridge = useMemo(
    () =>
      new AgentBridgeClient({
        workspaceId: workspaceId ?? "",
        sessionId: sessionId ?? "",
      }),
    [workspaceId, sessionId],
  )
  const active = enabled && Boolean(workspaceId && sessionId)
  const callbacks = useRef({ bridge, active, onEvent, onWithdraw })
  callbacks.current = { bridge, active, onEvent, onWithdraw }
  const empty = useMemo<AgentBridgeState>(
    () => ({ ...initialAgentBridgeState(sessionId ?? ""), loading: false }),
    [sessionId],
  )
  const state = useSyncExternalStore(
    bridge.subscribe,
    bridge.getSnapshot,
    bridge.getSnapshot,
  )
  useEffect(() => {
    if (!active) return
    bridge.start({
      onEvent: (event) => {
        const current = callbacks.current
        if (current.bridge === bridge && current.active)
          current.onEvent?.(event)
      },
      onWithdraw: (turnId, text) => {
        const current = callbacks.current
        if (current.bridge === bridge && current.active)
          current.onWithdraw?.(turnId, text)
      },
    })
    return () => bridge.stop()
  }, [bridge, active])
  const current = active ? state : empty
  return {
    messages: current.messages,
    activeTurn: current.activeTurn,
    runtimeStatus: current.runtimeStatus,
    interactions: current.interactions,
    connected: current.connected,
    loading: current.loading,
    loadingOlder: current.loadingOlder,
    error: current.error,
    historyError: current.historyError,
    historyStatus: current.historyStatus,
    connectionError: current.connectionError,
    connectionStatus: current.connectionStatus,
    resumingStream: current.resumingStream,
    commandError: current.commandError,
    historyRevision: current.historyRevision,
    hasMore: current.hasMore,
    legacyDraft: current.legacyDraft,
    hasMessages: current.messages.some(
      (message) =>
        ["user", "assistant", "tool"].includes(message.role) &&
        !["system", "metadata"].includes(message.kind ?? ""),
    ),
    loadOlder: bridge.loadOlder,
    retryHistory: bridge.retryHistory,
    retryConnection: bridge.retryConnection,
    send: bridge.send,
    cancel: bridge.cancel,
    answer: bridge.answer,
    clearError: bridge.clearError,
    clearCommandError: bridge.clearCommandError,
  }
}
