import type { AgentMessage } from "@/lib/agentBridge"
import type { OwnedAgentTurn } from "./agentDraft"

export type AgentSendPhase =
  | "preparing"
  | "sending"
  | "unconfirmed"
  | "accepted"

export type PendingAgentSend = {
  turnId: string
  text: string
  createdAt: string
  phase: AgentSendPhase
}

/** Recover display ownership without treating an unfinished command as accepted. */
export function recoverPendingAgentSend(
  turns: ReadonlyMap<string, OwnedAgentTurn>,
): PendingAgentSend | null {
  for (const [turnId, owned] of [...turns].reverse()) {
    if (
      owned.origin !== "edit" &&
      !owned.withdrawn &&
      owned.delivery &&
      owned.delivery !== "accepted"
    )
      return {
        turnId,
        text: owned.text,
        createdAt: owned.createdAt ?? new Date().toISOString(),
        phase: "unconfirmed",
      }
  }
  return null
}

/** Overlay local feedback only in presentation, never in the bridge journal. */
export function projectPendingAgentMessages(
  messages: AgentMessage[],
  pending: PendingAgentSend | null,
): AgentMessage[] {
  if (
    !pending ||
    messages.some(
      (message) =>
        message.role === "user" &&
        (message.id === pending.turnId || message.turn_id === pending.turnId),
    )
  )
    return messages
  const ordinal = messages.reduce(
    (maximum, message, index) => Math.max(maximum, message.ordinal ?? index),
    0,
  )
  return [
    ...messages,
    {
      id: pending.turnId,
      turn_id: pending.turnId,
      role: "user",
      kind: "text",
      content: pending.text,
      created_at: pending.createdAt,
      ordinal: ordinal + 1,
      local_send_placeholder: true,
      ...(pending.phase !== "accepted"
        ? { pending_send_state: pending.phase }
        : {}),
    },
  ]
}
