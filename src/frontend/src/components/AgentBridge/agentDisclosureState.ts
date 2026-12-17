import {
  type AgentElementNode,
  agentToolCallElement,
  elementExpansionKeys,
} from "./agentElementsModel"
import {
  agentExecutionState,
  summarizeAgentExecutionStates,
} from "./agentExecutionState"

/** Include nested activities and their stable expansion aliases. */
export function agentDisclosureNodes(nodes: readonly AgentElementNode[]) {
  const result: AgentElementNode[] = []
  for (const node of nodes) {
    if (node.kind === "message" || node.kind === "interaction") continue
    result.push(node)
    if (node.kind === "tools")
      result.push(...node.calls.map(agentToolCallElement))
    if (node.kind === "task") {
      if (node.launch) result.push(agentToolCallElement(node.launch))
      result.push(...agentDisclosureNodes(node.children))
    }
  }
  return result
}

/** Recognize a real settled activity without inventing an unknown status. */
function terminal(node: AgentElementNode): boolean {
  const status =
    node.kind === "tools"
      ? summarizeAgentExecutionStates(node.calls.map((call) => call.status))
          .status
      : node.kind === "reasoning"
        ? summarizeAgentExecutionStates(
            node.messages.map((message) => message.status),
          ).status
        : node.kind === "task"
          ? agentExecutionState(node.message.status)
          : undefined
  return (
    status !== undefined &&
    [
      "completed",
      "failed",
      "interrupted",
      "cancelled",
      "stopped",
      "answered",
      "denied",
    ].includes(status)
  )
}

/** Remember automatic closure separately from a reader's manual choices. */
export function settledAgentDisclosureKeys(
  nodes: readonly AgentElementNode[],
  previous: ReadonlySet<string>,
): Set<string> {
  const activities = agentDisclosureNodes(nodes)
  const allowed = new Set(activities.flatMap(elementExpansionKeys))
  const next = new Set([...previous].filter((key) => allowed.has(key)))
  for (const node of activities)
    if (terminal(node))
      for (const key of elementExpansionKeys(node)) next.add(key)
  return next
}

/** Give manual choices precedence over temporary reading and native defaults. */
export function mergeAgentDisclosureOverrides(
  settled: ReadonlySet<string>,
  reading: ReadonlySet<string>,
  manual: ReadonlyMap<string, boolean>,
): Map<string, boolean> {
  const result = new Map<string, boolean>()
  const put = (key: string, open: boolean) => {
    result.delete(key)
    result.set(key, open)
  }
  for (const key of settled) put(key, false)
  for (const key of reading) put(key, true)
  for (const [key, open] of manual) put(key, open)
  return result
}

/** Preserve a reading leaf when visual grouping introduces a new ancestor. */
export function agentReadingDisclosureKeys(
  nodes: readonly AgentElementNode[],
  reading: ReadonlySet<string>,
): Set<string> {
  const result = new Set(reading)
  const visit = (node: AgentElementNode): boolean => {
    if (node.kind === "message" || node.kind === "interaction") return false
    const keys = elementExpansionKeys(node)
    let protectedContent = keys.some((key) => reading.has(key))
    const children =
      node.kind === "tools"
        ? node.calls.map(agentToolCallElement)
        : node.kind === "task"
          ? [
              ...(node.launch ? [agentToolCallElement(node.launch)] : []),
              ...node.children,
            ]
          : []
    for (const child of children)
      protectedContent = visit(child) || protectedContent
    if (protectedContent) for (const key of keys) result.add(key)
    return protectedContent
  }
  nodes.forEach(visit)
  return result
}

export { elementExpansionKeys }
