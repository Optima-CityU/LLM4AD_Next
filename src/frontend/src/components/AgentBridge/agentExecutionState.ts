export type AgentExecutionState =
  | "pending"
  | "accepted"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "stopped"
  | "answered"
  | "denied"

const knownStates = new Set<AgentExecutionState>([
  "pending",
  "accepted",
  "running",
  "cancelling",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "stopped",
  "answered",
  "denied",
])

/** Normalize documented aliases without changing native message records. */
export function agentExecutionState(
  status: string | undefined,
): AgentExecutionState | undefined {
  if (status === "error") return "failed"
  return knownStates.has(status as AgentExecutionState)
    ? (status as AgentExecutionState)
    : undefined
}

/** Summarize every member; a successful last member cannot hide interruption. */
export function summarizeAgentExecutionStates(
  statuses: readonly (string | undefined)[],
): {
  status: AgentExecutionState | undefined
  counts: ReadonlyMap<AgentExecutionState | "unknown", number>
} {
  const states = statuses.map(agentExecutionState)
  const counts = new Map<AgentExecutionState | "unknown", number>()
  for (const state of states) {
    const key = state ?? "unknown"
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const priority: AgentExecutionState[] = [
    "cancelling",
    "running",
    "accepted",
    "pending",
    "failed",
    "interrupted",
    "stopped",
    "cancelled",
    "denied",
  ]
  const status =
    priority.find((state) => counts.has(state)) ??
    (states.length > 0 && states.every((state) => state === states[0])
      ? states[0]
      : undefined)
  return { status, counts }
}
