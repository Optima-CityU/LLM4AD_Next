import type { AgentElementNode, AgentToolCall } from "./agentElementsModel"
import { agentExecutionState } from "./agentExecutionState"
import { agentContentText } from "./agentPresentation"

/** Match only diagnostics from failed tools, never text in a normal response. */
export function toolFailureReason(call: AgentToolCall) {
  if (agentExecutionState(call.status) !== "failed") return
  const text = agentContentText(call.content)
    .trim()
    .replace(/^<tool_use_error>\s*|\s*<\/tool_use_error>$/g, "")
  if (text === "Tool is not approved for this helper agent")
    return "helperPermission"
  if (text === "Tool path is outside the active research stage boundary")
    return "path"
  if (text === "MCP tool is not approved by the active research profile")
    return "profile"
  if (/^File does not exist\.(?:\s|$)/.test(text)) return "missing"
  if (/^File has not been read yet\.(?:\s|$)/.test(text)) return "mustRead"
  if (
    call.name?.startsWith("mcp__arxiv__") &&
    text.includes("seconds_until_next_slot")
  )
    return "arxivGate"
  return "other"
}

type SequenceItem = {
  nodes: AgentElementNode[]
  reason?: ReturnType<typeof toolFailureReason>
}

/** Compress adjacent, attributable failures without changing the original tool run. */
export function toolFailureGroups(nodes: AgentElementNode[]): SequenceItem[] {
  const groups: SequenceItem[] = []
  for (const node of nodes) {
    const reason =
      node.kind === "tool" ? toolFailureReason(node.call) : undefined
    const last = groups[groups.length - 1]
    const first = last?.nodes[0]
    if (
      reason &&
      reason !== "other" &&
      reason === last?.reason &&
      node.turnId &&
      node.turnId === first.turnId &&
      (node.parentToolUseId !== undefined || node.agentId) &&
      node.parentToolUseId === first.parentToolUseId &&
      node.agentId === first.agentId
    ) {
      last.nodes.push(node)
    } else {
      groups.push({ nodes: [node], reason })
    }
  }
  return groups
}
