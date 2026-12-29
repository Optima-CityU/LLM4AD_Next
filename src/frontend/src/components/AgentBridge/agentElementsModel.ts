import type { AgentInteractionPayload } from "@/client"
import type { AgentInteraction, AgentMessage } from "@/lib/agentBridge"
import { type AnalysisRun, analysisRun } from "../../lib/autoDesignRun"
import { isBlankAgentAssistantProse } from "./agentPresentation"
import { agentTaskKind } from "./agentToolLabels"

type ElementBase = {
  id: string
  messageIds: string[]
  ordinal: number
  turnId?: string
  parentToolUseId?: string | null
  agentId?: string
}

export type AgentToolCall = ElementBase & {
  name?: string
  callId?: string
  input?: unknown
  content?: unknown
  status?: string
  analysis?: {
    run?: AnalysisRun
    label?: string
    script?: string
    cached?: boolean
    durationMs?: number
    timedOut?: boolean
  }
  messages: AgentMessage[]
}

function record(value: unknown) {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>
}

function decode(value: unknown) {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

/** Unwrap only known SDK envelopes. Script input, stdout and arbitrary prose are not records. */
function analysisResult(call: AgentToolCall) {
  const raw = record(call.messages[call.messages.length - 1]?.raw_content)
  for (const source of [
    call.content,
    raw?.native,
    raw?.tool_use_result,
    raw?.hook,
  ]) {
    const value = decode(source)
    const envelope = record(value)
    const blocks = Array.isArray(value) ? value : envelope?.content
    const block =
      Array.isArray(blocks) && blocks.length === 1
        ? record(blocks[0])
        : undefined
    const result =
      record(envelope?.structuredContent) ??
      (block?.type === "text" ? record(decode(block.text)) : envelope)
    if (typeof result?.status === "string") return result
  }
}

/** An MCP request can succeed even when its Python process failed. */
function projectAnalysisCall(call: AgentToolCall) {
  const execute = call.name === "mcp__llm4ad_autodesign__run_analysis_script"
  if (!execute && call.name !== "mcp__llm4ad_autodesign__get_analysis_output")
    return
  const input = call.input as Record<string, unknown> | undefined
  if (execute)
    call.analysis = {
      label: typeof input?.label === "string" ? input.label : undefined,
      script: typeof input?.script === "string" ? input.script : undefined,
    }
  if (call.status !== "completed") return
  const result = analysisResult(call)
  if (!result) return
  if (result.status === "completed") {
    const parsed = analysisRun.safeParse(result)
    if (parsed.success) call.analysis = { ...call.analysis, run: parsed.data }
  }
  if (!execute || !call.analysis) return
  if (result.status === "failed" || result.status === "timed_out") {
    call.status = "failed"
    call.analysis.timedOut = result.status === "timed_out"
  } else if (result.status === "cancelled") call.status = "cancelled"
  if (typeof result.label === "string") call.analysis.label = result.label
  if (
    typeof result.duration_ms === "number" &&
    Number.isFinite(result.duration_ms)
  )
    call.analysis.durationMs = result.duration_ms
  call.analysis.cached = result.cached === true
}

/** Surface each result once, even when tools or subagents are collapsed. */
export function analysisRunsForRow(node: AgentElementNode): AnalysisRun[] {
  const runs = new Map<string, AnalysisRun>()
  function collect(call: AgentToolCall) {
    const run = call.analysis?.run
    if (run) runs.set(`${run.task_id}/${run.id}`, run)
  }
  function visit(child: AgentElementNode) {
    if (child.kind === "tool") collect(child.call)
    else if (child.kind === "tools") child.calls.forEach(collect)
    else if (child.kind === "task") child.children.forEach(visit)
  }
  visit(node)
  return [...runs.values()]
}
export type AgentMessageElement = ElementBase & {
  kind: "message"
  message: AgentMessage
}
export type AgentReasoningElement = ElementBase & {
  kind: "reasoning"
  messages: AgentMessage[]
}
export type AgentToolElement = ElementBase & {
  kind: "tools"
  calls: AgentToolCall[]
}
export type AgentToolCallElement = ElementBase & {
  kind: "tool"
  call: AgentToolCall
}
export type AgentTaskElement = ElementBase & {
  kind: "task"
  taskId?: string
  taskType?: string
  spawnCallId?: string
  message: AgentMessage
  launch?: AgentToolCall
  children: AgentElementNode[]
  presentation?: {
    kind: "subagent" | "background" | "task"
    kindSource: "native-task-type" | "native-agent-tool-result" | "unknown"
    brief?: { text: string; source: "launch-description" | "task-description" }
    result?: NativeAgentResult
  }
}
type NativeAgentResult = {
  source: "native-agent-tool-result"
  agentId: string
  text: string
}
export type AgentInteractionElement = ElementBase & {
  kind: "interaction"
  interaction: AgentInteractionPayload
  ownerLabel?: string
}
export type AgentElementNode =
  | AgentMessageElement
  | AgentReasoningElement
  | AgentToolElement
  | AgentToolCallElement
  | AgentTaskElement
  | AgentInteractionElement

/** Keep run expansion separate from the details of its native members. */
export function elementExpansionKeys(node: AgentElementNode): string[] {
  const turn = node.turnId ?? ""
  if (node.kind === "task") return [`task:${turn}:${node.taskId ?? node.id}`]
  const namespace =
    node.kind === "tools"
      ? "run-member"
      : node.kind === "tool"
        ? "call"
        : node.kind === "reasoning"
          ? "thought"
          : node.kind
  return [...new Set(node.messageIds)].map((id) => `${namespace}:${turn}:${id}`)
}

/** Project one call without reusing its enclosing run's disclosure state. */
export function agentToolCallElement(
  call: AgentToolCall,
): AgentToolCallElement {
  return {
    id: call.id,
    messageIds: [...call.messageIds],
    ordinal: call.ordinal,
    turnId: call.turnId,
    parentToolUseId: call.parentToolUseId,
    agentId: call.agentId,
    kind: "tool",
    call,
  }
}

/** Keep an actionable request mounted even when its task is outside the window. */
export function agentElementHasPendingInteraction(
  node: AgentElementNode,
): boolean {
  return node.kind === "interaction"
    ? (node.interaction.state ?? "pending") === "pending"
    : node.kind === "task" &&
        node.children.some(agentElementHasPendingInteraction)
}

const text = (value: unknown) =>
  typeof value === "string" && value ? value : undefined
const parent = (value: unknown) => (value === null ? null : text(value))
const isTool = (message: AgentMessage) =>
  ["tool", "tool_use", "tool_result"].includes(message.kind ?? "") ||
  message.role === "tool"
const base = (message: AgentMessage, index: number): ElementBase => ({
  id: message.id,
  messageIds: [message.id],
  ordinal: message.ordinal ?? index,
  turnId: message.turn_id,
  parentToolUseId: parent(message.parent_tool_use_id),
  agentId: text(message.agent_id),
})
const compatible = (left?: string | null, right?: string | null) =>
  left === undefined || right === undefined || left === right

/** Read only the recognized final response of a first-party Agent launcher. */
function nativeAgentResult(call: AgentToolCall): NativeAgentResult | undefined {
  if (
    !["Agent", "Task"].includes(call.name ?? "") ||
    call.status !== "completed"
  )
    return
  let value = call.content
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const result = value as Record<string, unknown>
  if (
    typeof result.agentId !== "string" ||
    !result.agentId.trim() ||
    result.agentId !== result.agentId.trim() ||
    result.status !== "completed" ||
    !Array.isArray(result.content) ||
    !result.content.length ||
    !result.content.every(
      (block) =>
        block &&
        typeof block === "object" &&
        block.type === "text" &&
        typeof block.text === "string",
    )
  )
    return
  return {
    source: "native-agent-tool-result",
    agentId: result.agentId,
    text: result.content.map((block) => block.text).join("\n\n"),
  }
}
/** Fold visual runs after verified ownership has already been assigned. */
function fold(nodes: AgentElementNode[]): AgentElementNode[] {
  const result: AgentElementNode[] = []
  for (const node of nodes.sort(
    (left, right) => left.ordinal - right.ordinal,
  )) {
    const previous = result[result.length - 1]
    if (
      previous?.turnId &&
      previous.turnId === node.turnId &&
      node.kind === "tool" &&
      (previous.kind === "tool" || previous.kind === "tools")
    ) {
      const calls = previous.kind === "tools" ? previous.calls : [previous.call]
      result[result.length - 1] = {
        id: previous.id,
        messageIds: [...previous.messageIds, ...node.messageIds],
        ordinal: previous.ordinal,
        turnId: previous.turnId,
        parentToolUseId:
          previous.parentToolUseId === node.parentToolUseId
            ? previous.parentToolUseId
            : undefined,
        agentId:
          previous.agentId === node.agentId ? previous.agentId : undefined,
        kind: "tools",
        calls: [...calls, node.call],
      }
    } else result.push(node)
  }
  return result
}

/** Project authoritative records into display rows without mutating the journal. */
export function projectAgentElements(
  messages: AgentMessage[],
  pendingInteractions: AgentInteraction[] = [],
): AgentElementNode[] {
  const ordered = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => !isBlankAgentAssistantProse(message))
    .sort(
      (a, b) => (a.message.ordinal ?? a.index) - (b.message.ordinal ?? b.index),
    )
  const calls: AgentToolCall[] = []
  const tasks = new Map<string, AgentTaskElement>()
  const interactions = new Map<string, AgentInteractionElement>()
  const nodes: AgentElementNode[] = []

  const retainInteraction = (
    interaction: AgentInteractionPayload,
    source: ElementBase,
  ) => {
    const previous = interactions.get(interaction.id)
    if (
      previous &&
      previous.interaction.state !== "pending" &&
      interaction.state === "pending"
    )
      return
    interactions.set(interaction.id, {
      ...source,
      id: `interaction:${interaction.id}`,
      messageIds: [
        ...new Set([...(previous?.messageIds ?? []), ...source.messageIds]),
      ],
      ordinal: Math.min(previous?.ordinal ?? source.ordinal, source.ordinal),
      kind: "interaction",
      interaction,
      turnId: interaction.turn_id,
      parentToolUseId:
        interaction.parent_tool_use_id === undefined
          ? source.parentToolUseId
          : parent(interaction.parent_tool_use_id),
      agentId: text(interaction.agent_id) ?? source.agentId,
    })
  }

  for (const { message, index } of ordered) {
    const source = base(message, index)
    if (message.interaction) {
      retainInteraction(message.interaction, source)
      continue
    }
    if (message.kind === "agent") {
      const taskId = text(message.task_id)
      const key = `${message.turn_id ?? ""}:${taskId ?? message.id}`
      const previous = tasks.get(key)
      if (previous) {
        previous.message = { ...previous.message, ...message }
        previous.messageIds.push(message.id)
        previous.taskType = text(message.task_type) ?? previous.taskType
        previous.spawnCallId = text(message.tool_use_id) ?? previous.spawnCallId
        previous.agentId = source.agentId ?? previous.agentId
      } else
        tasks.set(key, {
          ...source,
          kind: "task",
          taskId,
          taskType: text(message.task_type),
          spawnCallId: text(message.tool_use_id),
          message,
          children: [],
        })
      continue
    }
    if (isTool(message)) {
      const callId = text(message.tool_use_id)
      const previous = callId
        ? calls.find(
            (call) =>
              call.callId === callId &&
              call.turnId === source.turnId &&
              compatible(call.parentToolUseId, source.parentToolUseId) &&
              compatible(call.agentId, source.agentId),
          )
        : undefined
      if (previous) {
        previous.messageIds.push(message.id)
        previous.messages.push(message)
        previous.name = message.tool_name ?? previous.name
        previous.input = message.input ?? previous.input
        previous.content = message.content ?? previous.content
        previous.status = message.status ?? previous.status
        if (previous.parentToolUseId === undefined)
          previous.parentToolUseId = source.parentToolUseId
        previous.agentId ??= source.agentId
      } else
        calls.push({
          ...source,
          callId,
          name: message.tool_name,
          input: message.input,
          content: message.content,
          status: message.status,
          messages: [message],
        })
      continue
    }
    nodes.push(
      message.kind === "thinking"
        ? { ...source, kind: "reasoning", messages: [message] }
        : { ...source, kind: "message", message },
    )
  }

  for (const pending of pendingInteractions) {
    if (interactions.has(pending.id)) continue
    const owner = pending.tool_use_id
      ? calls.find((call) => call.callId === pending.tool_use_id)
      : undefined
    const interaction: AgentInteractionPayload = {
      ...pending,
      turn_id: pending.turn_id ?? "",
      state: pending.state ?? "pending",
    }
    retainInteraction(
      interaction,
      owner ?? {
        id: `interaction:${pending.id}`,
        messageIds: [],
        ordinal: ordered.length
          ? Math.max(
              ...ordered.map(({ message, index }) => message.ordinal ?? index),
            ) + 1
          : 0,
      },
    )
  }

  const taskList = [...tasks.values()]
  const results = new Map(calls.map((call) => [call, nativeAgentResult(call)]))
  for (const task of taskList) {
    if (
      task.spawnCallId ||
      task.message.tool_use_id != null ||
      !task.taskId ||
      !task.turnId?.trim() ||
      agentTaskKind(task.taskType) === "background"
    )
      continue
    const candidates = calls.filter(
      (call) =>
        call.callId &&
        call.turnId === task.turnId &&
        results.get(call)?.agentId === task.taskId,
    )
    if (candidates.length !== 1) continue
    const candidate = candidates[0]
    if (
      taskList.some(
        (other) =>
          other !== task &&
          other.turnId === task.turnId &&
          other.spawnCallId === candidate.callId,
      )
    )
      continue
    task.spawnCallId = candidate.callId
  }

  for (const call of calls) {
    projectAnalysisCall(call)
    const interaction =
      call.callId &&
      [...interactions.values()].find(
        (entry) =>
          entry.interaction.tool_use_id === call.callId &&
          entry.interaction.turn_id === call.turnId,
      )
    if (interaction) {
      interaction.ordinal = Math.min(interaction.ordinal, call.ordinal)
      interaction.messageIds = [
        ...new Set([...call.messageIds, ...interaction.messageIds]),
      ]
      continue
    }
    const launch =
      call.callId &&
      call.turnId &&
      [...tasks.values()].find(
        (task) =>
          task.spawnCallId === call.callId && task.turnId === call.turnId,
      )
    if (launch) {
      launch.launch = call
      launch.ordinal = Math.min(launch.ordinal, call.ordinal)
      launch.messageIds = [
        ...new Set([...call.messageIds, ...launch.messageIds]),
      ]
    } else nodes.push(agentToolCallElement(call))
  }
  nodes.push(...interactions.values())
  for (const task of taskList) {
    const result =
      task.launch && task.turnId?.trim() && task.launch.turnId === task.turnId
        ? results.get(task.launch)
        : undefined
    const verifiedResult =
      result &&
      (!task.taskId || result.agentId === task.taskId) &&
      agentTaskKind(task.taskType) !== "background"
        ? result
        : undefined
    const nativeKind = agentTaskKind(task.taskType)
    const launchInput = task.launch?.input
    const description =
      task.launch &&
      ["Agent", "Task"].includes(task.launch.name ?? "") &&
      launchInput &&
      typeof launchInput === "object" &&
      !Array.isArray(launchInput)
        ? text((launchInput as Record<string, unknown>).description)
        : undefined
    const brief = description ?? text(task.message.content)
    task.presentation = {
      kind:
        nativeKind !== "task"
          ? nativeKind
          : verifiedResult
            ? "subagent"
            : "task",
      kindSource:
        nativeKind !== "task"
          ? "native-task-type"
          : verifiedResult
            ? "native-agent-tool-result"
            : "unknown",
      brief: brief
        ? {
            text: brief,
            source: description ? "launch-description" : "task-description",
          }
        : undefined,
      result: verifiedResult?.text.trim() ? verifiedResult : undefined,
    }
  }
  const top: AgentElementNode[] = []
  for (const node of nodes) {
    const owner =
      node.turnId &&
      node.parentToolUseId &&
      taskList.find(
        (task) =>
          task.spawnCallId === node.parentToolUseId &&
          task.turnId === node.turnId,
      )
    if (node.kind === "interaction" && node.interaction.state === "pending") {
      if (owner)
        node.ownerLabel =
          text(owner.message.content) ?? owner.taskId ?? owner.id
      top.push(node)
    } else if (owner) {
      owner.children.push(node)
      owner.messageIds.push(...node.messageIds)
      owner.ordinal = Math.min(owner.ordinal, node.ordinal)
    } else top.push(node)
  }
  const taskOwners = new Map<AgentTaskElement, AgentTaskElement>()
  for (const task of taskList) {
    const owner =
      task.turnId &&
      task.parentToolUseId &&
      taskList.find(
        (candidate) =>
          candidate !== task &&
          candidate.turnId === task.turnId &&
          candidate.spawnCallId === task.parentToolUseId,
      )
    if (owner) taskOwners.set(task, owner)
  }
  const nested = new Set<AgentTaskElement>()
  for (const [task, owner] of taskOwners) {
    const seen = new Set([task])
    let current: AgentTaskElement | undefined = owner
    while (current && !seen.has(current)) {
      seen.add(current)
      current = taskOwners.get(current)
    }
    if (current) continue
    owner.children.push(task)
    owner.ordinal = Math.min(owner.ordinal, task.ordinal)
    nested.add(task)
  }
  for (const task of taskList)
    task.children.sort((left, right) => left.ordinal - right.ordinal)
  return fold([...top, ...taskList.filter((task) => !nested.has(task))])
}

/** Map every retained native member to its current measured top-level row. */
export function agentElementMemberRows(nodes: AgentElementNode[]) {
  const rows = new Map<string, number>()
  const add = (node: AgentElementNode, index: number) => {
    rows.set(node.id, index)
    for (const id of node.messageIds) rows.set(id, index)
    const calls =
      node.kind === "tool"
        ? [node.call]
        : node.kind === "tools"
          ? node.calls
          : node.kind === "task" && node.launch
            ? [node.launch]
            : []
    for (const call of calls) {
      rows.set(call.id, index)
      if (call.callId) rows.set(call.callId, index)
      for (const id of call.messageIds) rows.set(id, index)
    }
    if (node.kind === "task")
      for (const child of node.children) add(child, index)
  }
  nodes.forEach(add)
  return rows
}
