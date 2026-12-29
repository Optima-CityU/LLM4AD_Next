import { expect, test } from "bun:test"
import type { TFunction } from "i18next"
import {
  agentElementMemberRows,
  analysisRunsForRow,
  elementExpansionKeys,
  projectAgentElements,
} from "../src/components/AgentBridge/agentElementsModel"
import {
  groupAgentMessages,
  isBlankAgentAssistantProse,
} from "../src/components/AgentBridge/agentPresentation"
import {
  agentTaskKind,
  agentToolLabel,
} from "../src/components/AgentBridge/agentToolLabels"
import type { AgentMessage } from "../src/lib/agentBridge"
import nativePositive from "./fixtures/agent-subagent-native-positive.json"
import subagentFixture from "./fixtures/agent-subagent-results.json"
import nativeNegative from "./fixtures/agent-trace-demo.json"

const tool = (id: string, patch: Partial<AgentMessage> = {}): AgentMessage => ({
  id,
  role: "assistant",
  kind: "tool",
  tool_name: "Read",
  tool_use_id: id,
  turn_id: "turn-one",
  status: "completed",
  parent_tool_use_id: null,
  ...patch,
})

const prose = (
  id: string,
  content: unknown,
  patch: Partial<AgentMessage> = {},
): AgentMessage => ({
  id,
  role: "assistant",
  kind: "text",
  turn_id: "turn-one",
  content,
  ...patch,
})

test("blank ordinary assistant prose is removed before mixed tool grouping without changing the journal", () => {
  const rows = [
    tool("read", { ordinal: 1 }),
    prose("space", " \t\r\n", { ordinal: 2 }),
    prose("blocks", [{ type: "text", text: "\u00a0" }, "\n"], { ordinal: 3 }),
    tool("grep", { tool_name: "Grep", ordinal: 4 }),
    prose("empty", "", { ordinal: 5 }),
    tool("publish", {
      tool_name: "publish_document",
      content: { success: true, source_committed: true },
      ordinal: 6,
    }),
  ]
  const before = JSON.stringify(rows)
  const nodes = projectAgentElements(rows)
  expect(nodes).toHaveLength(1)
  if (nodes[0].kind !== "tools") throw new Error("Expected one visual tool run")
  expect(nodes[0].calls.map((call) => call.callId)).toEqual([
    "read",
    "grep",
    "publish",
  ])
  expect(nodes[0].messageIds).toEqual(["read", "grep", "publish"])
  expect(nodes[0].calls[2].content).toBe(rows[5].content)
  expect(nodes[0].ordinal).toBe(1)
  expect(JSON.stringify(rows)).toBe(before)
})

test("known whitespace text blocks create no visual rows or native member aliases", () => {
  const rows = [
    prose("plain", "\u2003 \n"),
    prose("array-strings", ["\t", "\n"]),
    prose("array-text", [{ type: "text", text: "  " }]),
    prose("text-block", { type: "text", text: "\r\n" }),
    prose("empty-array", []),
    prose("null", null),
    prose("missing", undefined),
    prose("legacy-null-kind", " ", {
      kind: null,
    } as unknown as Partial<AgentMessage>),
  ]
  const before = JSON.stringify(rows)
  const nodes = projectAgentElements(rows)
  expect(nodes).toEqual([])
  expect(agentElementMemberRows(nodes).size).toBe(0)
  expect(JSON.stringify(rows)).toBe(before)
})

test("a blank placeholder later renders meaningful prose at its original position", () => {
  const placeholder = prose("placeholder", " ", { ordinal: 20 })
  const rows = [
    tool("first", { ordinal: 10 }),
    placeholder,
    tool("last", { ordinal: 30 }),
  ]
  const blank = projectAgentElements(rows)
  expect(blank).toHaveLength(1)
  const meaningful = { ...placeholder, content: "The actual explanation." }
  const nodes = projectAgentElements([rows[0], meaningful, rows[2]])
  expect(nodes.map((node) => node.kind)).toEqual(["tool", "message", "tool"])
  expect(nodes[1].id).toBe("placeholder")
  expect(nodes[1].ordinal).toBe(20)
  expect(nodes[1].kind === "message" && nodes[1].message).toBe(meaningful)
  expect(placeholder.content).toBe(" ")
})

test("legacy visual grouping uses the same blank-prose rule", () => {
  const rows = [tool("legacy-a"), prose("space", " "), tool("legacy-b")]
  const groups = groupAgentMessages(rows)
  expect(groups).toHaveLength(1)
  expect(groups[0].messages.map((message) => message.id)).toEqual([
    "legacy-a",
    "legacy-b",
  ])
  expect(rows).toHaveLength(3)
})

test("blank prose filtering retains user, thought, tool, error, interaction and unknown structured evidence", () => {
  const interaction = {
    id: "blank-question",
    turn_id: "turn-one",
    tool_name: "AskUserQuestion",
    state: "pending" as const,
    input: { questions: [{ question: "Keep?", options: [{ label: "Yes" }] }] },
  }
  const rows = [
    prose("user", " ", { role: "user" }),
    prose("system", " ", { role: "system" }),
    prose("thought", " ", { kind: "thinking" }),
    tool("empty-tool", { content: " " }),
    prose("error", " ", { kind: "error" }),
    prose("raw", " ", { kind: "raw" }),
    prose("unknown-kind", " ", { kind: "future-native-kind" }),
    prose("question", " ", { interaction }),
    prose("unknown-object", { type: "future-block", text: " " }),
    prose("mixed-blocks", [
      { type: "text", text: " " },
      { type: "image", source: { id: "opaque" } },
    ]),
    prose("text-extra", [
      { type: "text", text: " ", annotation: { id: "evidence" } },
    ]),
    prose("missing-type", [{ text: " " }]),
    prose("unknown-outer", " ", { native_payload: { type: "future-payload" } }),
  ]
  const before = JSON.stringify(rows)
  const nodes = projectAgentElements(rows)
  const members = agentElementMemberRows(nodes)
  for (const row of rows) expect(members.has(row.id)).toBe(true)
  expect(JSON.stringify(rows)).toBe(before)
})

test("the shared predicate accepts only plain blank text and retains mixed or attributed payloads", () => {
  for (const content of [
    null,
    undefined,
    "",
    " \t\n\r\u00a0\u2003\ufeff",
    [],
    [" ", "\n"],
    [{ type: "text", text: "\t" }],
    { type: "text", text: " " },
  ]) {
    expect(isBlankAgentAssistantProse(prose("blank", content))).toBe(true)
    expect(
      isBlankAgentAssistantProse(prose("legacy", content, { kind: undefined })),
    ).toBe(true)
  }
  for (const content of [
    "Meaningful text",
    "\u200b",
    [" ", "A real explanation"],
    [
      { type: "text", text: " " },
      { type: "tool_result", content: "Published" },
    ],
    [{ type: "future-block", text: " " }],
    [{ type: "text", text: " ", annotations: [] }],
    [{ text: " " }],
    [[{ type: "text", text: " " }]],
  ])
    expect(isBlankAgentAssistantProse(prose("retained", content))).toBe(false)
  for (const patch of [
    { tool_name: "publish_document" },
    { tool_use_id: "publication" },
    { task_id: "native-task" },
    { input: {} },
    { error: "Recorded failure" },
    { is_error: true },
    { is_api_error_message: true },
    { native_payload: { text: "" } },
    { raw_content: { type: "future-block", text: " " } },
  ])
    expect(isBlankAgentAssistantProse(prose("attributed", " ", patch))).toBe(
      false,
    )
  expect(
    isBlankAgentAssistantProse(
      prose("native-text", " ", {
        raw_content: { type: "text", text: " " },
      }),
    ),
  ).toBe(true)
  expect(
    isBlankAgentAssistantProse(
      prose("native-unknown", null, {
        raw_content: { type: "unknown", payload: "Keep original evidence" },
      }),
    ),
  ).toBe(false)
  expect(
    isBlankAgentAssistantProse(
      prose("outer-unknown", undefined, {
        native_payload: { outcome: "Retain" },
      }),
    ),
  ).toBe(false)
})

test("filtering preserves source-index fallback ordinals and every retained reference", () => {
  const first = tool("first")
  const second = tool("second")
  const rows = [prose("leading", " "), first, prose("between", "\n"), second]
  const nodes = projectAgentElements(rows)
  if (nodes[0]?.kind !== "tools") throw new Error("Expected one tool run")
  expect(nodes[0].ordinal).toBe(1)
  expect(nodes[0].calls.map((call) => call.ordinal)).toEqual([1, 3])
  expect(nodes[0].calls[0].messages[0]).toBe(first)
  expect(nodes[0].calls[1].messages[0]).toBe(second)
  expect(agentElementMemberRows(nodes).has("between")).toBe(false)
})

test("distinct calls fold across tool names while legacy result pairs retain one call and full originals", () => {
  const rows = [
    tool("call-a", {
      kind: "tool_use",
      input: { file_path: "/workspace/source/a.typ" },
      ordinal: 1,
    }),
    tool("call-b", { tool_name: "Grep", ordinal: 2 }),
    tool("result-a", {
      kind: "tool_result",
      role: "tool",
      tool_use_id: "call-a",
      content: "Full original output\n".repeat(100),
      ordinal: 3,
    }),
  ]
  const before = JSON.stringify(rows)
  const nodes = projectAgentElements(rows)
  expect(nodes).toHaveLength(1)
  expect(nodes[0].kind).toBe("tools")
  if (nodes[0].kind !== "tools") throw new Error("Expected tools")
  expect(nodes[0].calls).toHaveLength(2)
  expect(nodes[0].calls[0].messageIds).toEqual(["call-a", "result-a"])
  expect(nodes[0].calls[0].input).toEqual(rows[0].input)
  expect(nodes[0].calls[0].content).toBe(rows[2].content)
  expect(nodes[0].ordinal).toBe(1)
  expect(JSON.stringify(rows)).toBe(before)
})

test("text and turn boundaries stop visual runs while unrelated source metadata stays per-call", () => {
  const nodes = projectAgentElements([
    tool("a"),
    tool("b", { tool_name: "Bash" }),
    {
      id: "text",
      role: "assistant",
      turn_id: "turn-one",
      content: "A meaningful boundary",
    },
    tool("c"),
    tool("d", { turn_id: "turn-two" }),
    tool("e", { turn_id: "turn-two", parent_tool_use_id: "another-agent" }),
  ])
  expect(nodes.map((node) => node.kind)).toEqual([
    "tools",
    "message",
    "tool",
    "tools",
  ])
  expect(nodes[0].messageIds).toEqual(["a", "b"])
  expect(
    nodes[3].kind === "tools" &&
      nodes[3].calls.map((call) => call.parentToolUseId),
  ).toEqual([null, "another-agent"])
})

test("task lifecycle is authoritative and background commands remain distinct from subagents", () => {
  const rows = [
    tool("spawn", { tool_name: "Agent", ordinal: 1 }),
    {
      id: "agent:child",
      role: "assistant",
      kind: "agent",
      task_id: "child",
      task_type: "local_agent",
      tool_use_id: "spawn",
      turn_id: "turn-one",
      status: "running",
      content: "Research the evidence",
      ordinal: 2,
    },
    tool("child-read", { parent_tool_use_id: "spawn", ordinal: 3 }),
    tool("root-read", { ordinal: 4 }),
    tool("background-spawn", { tool_name: "Bash", ordinal: 5 }),
    {
      id: "agent:background",
      role: "assistant",
      kind: "agent",
      task_id: "background",
      task_type: "local_bash",
      tool_use_id: "background-spawn",
      turn_id: "turn-one",
      status: "running",
      ordinal: 6,
    },
  ] satisfies AgentMessage[]
  const nodes = projectAgentElements(rows)
  const child = nodes.find(
    (node) => node.kind === "task" && node.taskId === "child",
  )
  expect(child?.kind).toBe("task")
  if (!child || child.kind !== "task") throw new Error("Expected task")
  expect(child.message.status).toBe("running")
  expect(child.launch?.status).toBe("completed")
  expect(child.children.flatMap((node) => node.messageIds)).toContain(
    "child-read",
  )
  expect(child.children.flatMap((node) => node.messageIds)).not.toContain(
    "root-read",
  )
  expect(agentTaskKind(child.taskType)).toBe("subagent")
  expect(agentTaskKind("local_bash")).toBe("background")
  expect(agentTaskKind("unrecognized-history-type")).toBe("task")
  const members = agentElementMemberRows(nodes)
  expect(members.get("child-read")).toBe(members.get("agent:child"))
})

test("missing identity never joins unrelated legacy calls to a task or each other", () => {
  const nodes = projectAgentElements([
    tool("legacy-a", { tool_use_id: undefined }),
    tool("legacy-b", { tool_use_id: undefined }),
    {
      id: "unknown-task",
      role: "assistant",
      kind: "agent",
      task_type: "unknown",
      turn_id: "turn-one",
    },
  ])
  const task = nodes.find((node) => node.kind === "task")
  expect(task?.kind === "task" && task.launch).toBeUndefined()
  const calls = nodes.flatMap((node) =>
    node.kind === "tools" ? node.calls : [],
  )
  expect(calls).toHaveLength(2)
  expect(
    projectAgentElements([
      tool("a", { turn_id: undefined }),
      tool("b", { turn_id: undefined }),
    ]),
  ).toHaveLength(2)
})

test("retained interaction wins over a pending snapshot and occupies its owning tool position", () => {
  const interaction = {
    id: "question",
    turn_id: "turn-one",
    tool_use_id: "ask",
    tool_name: "AskUserQuestion",
    input: { questions: [{ question: "Choose", options: [{ label: "A,B" }] }] },
    state: "answered" as const,
    answer: { answers: { Choose: ["A,B"] } },
  }
  const nodes = projectAgentElements(
    [
      tool("ask", { tool_name: "AskUserQuestion", ordinal: 1 }),
      { id: "request-row", role: "assistant", ordinal: 2, interaction },
      tool("after", { ordinal: 3 }),
    ],
    [{ ...interaction, state: "pending" }],
  )
  expect(nodes.map((node) => node.kind)).toEqual(["interaction", "tool"])
  expect(nodes[0].kind === "interaction" && nodes[0].interaction.state).toBe(
    "answered",
  )
  expect(nodes[0].ordinal).toBe(1)
  expect(nodes[0].messageIds).toEqual(["ask", "request-row"])
})

test("group merges retain every original anchor member and distinct calls", () => {
  const before = projectAgentElements([
    tool("middle", { ordinal: 5 }),
    tool("last", { ordinal: 6 }),
  ])
  const after = projectAgentElements([
    tool("first", { ordinal: 4 }),
    tool("middle", { ordinal: 5 }),
    tool("last", { ordinal: 6 }),
  ])
  expect(before[0].id).toBe("middle")
  expect(after[0].id).toBe("first")
  const map = agentElementMemberRows(after)
  expect(map.get("middle")).toBe(0)
  expect(map.get("last")).toBe(0)
})

test("labels translate only known tool names and keep unknown native names literal", () => {
  const t = ((key: string) => key) as TFunction
  expect(agentToolLabel("Skill", t)).toBe(
    "agentBridge.runtimeProgress.tools.skill",
  )
  expect(agentToolLabel("Read", t)).toBe(
    "agentBridge.runtimeProgress.tools.read",
  )
  expect(agentToolLabel("mcp__unknown__<script>", t)).toBe(
    "mcp__unknown__<script>",
  )
  expect(agentToolLabel("mcp__llm4ad_stage__check_typst", t)).toBe(
    "agentBridge.elements.mcpTools.check_typst",
  )
  expect(agentToolLabel("mcp__llm4ad_autodesign__get_task_context", t)).toBe(
    "agentBridge.elements.mcpTools.get_task_context",
  )
  for (const name of [
    "get_experiment_summary",
    "query_experiment",
    "run_analysis_script",
    "get_analysis_output",
    "compare_experiments",
  ]) {
    expect(agentToolLabel(`mcp__llm4ad_autodesign__${name}`, t)).toBe(
      `agentBridge.elements.mcpTools.${name}`,
    )
  }
  expect(agentToolLabel("mcp__research_search__search", t)).toBe(
    "agentBridge.elements.mcpTools.search",
  )
  expect(agentToolLabel("mcp__unknown__check_typst", t)).toBe(
    "mcp__unknown__check_typst",
  )
})

const runTool = "mcp__llm4ad_autodesign__run_analysis_script"
const report = {
  id: "1".repeat(32),
  task_id: "88888888-8888-4888-8888-888888888888",
  status: "completed",
  created_at: "2026-12-29T00:00:00Z",
  label: "Generations",
  duration_ms: 422,
  cached: true,
  partial: false,
  files: [{ name: "history.csv", size: 82 }],
  source_count: 2,
}

test("live results and historical MCP blocks bind downloads to the returned run", () => {
  const blocks = [{ type: "text", text: JSON.stringify(report) }]
  for (const message of [
    { content: report },
    { content: JSON.stringify(report) },
    { content: blocks },
    { content: { content: blocks } },
    { content: { structuredContent: report } },
    { content: "summary", raw_content: { native: blocks } },
    { content: "summary", raw_content: { tool_use_result: report } },
  ]) {
    const [row] = projectAgentElements([
      tool("run", {
        tool_name: runTool,
        task_id: "different-child",
        input: { script_id: "a".repeat(32), files: [{ path: "internal.txt" }] },
        ...message,
      }),
    ])
    expect(analysisRunsForRow(row)).toEqual([report])
  }
})

test("grouped and nested calls show each output once outside the disclosure", () => {
  const [row] = projectAgentElements([
    tool("launch", { tool_name: "Agent" }),
    {
      id: "agent",
      role: "assistant",
      kind: "agent",
      turn_id: "turn-one",
      task_id: "child",
      tool_use_id: "launch",
    },
    tool("run", {
      tool_name: runTool,
      parent_tool_use_id: "launch",
      content: report,
    }),
    tool("read", {
      tool_name: "mcp__llm4ad_autodesign__get_analysis_output",
      parent_tool_use_id: "launch",
      content: report,
    }),
    tool("other", {
      tool_name: runTool,
      parent_tool_use_id: "launch",
      content: { ...report, id: "3".repeat(32), files: [] },
    }),
  ])
  expect(row.kind).toBe("task")
  expect(analysisRunsForRow(row).map((run) => run.id)).toEqual([
    report.id,
    "3".repeat(32),
  ])
})

test("attachments reject malformed metadata, untrusted text and failed or incomplete tools", () => {
  const bad = [
    { ...report, files: [{ name: "../report.md", size: 0 }] },
    { ...report, files: [...report.files, ...report.files] },
    { ...report, files: [{ name: "oversize.png", size: 3 * 1024 ** 2 }] },
    { ...report, id: "./untrusted" },
    { ...report, task_id: "other" },
    { ...report, status: "cancelled" },
    { ...report, status: "failed" },
    { stdout: JSON.stringify(report) },
    { content: JSON.stringify(report) },
    "truncated {",
  ]
  const rows = projectAgentElements([
    ...bad.map((content, i) =>
      tool(String(i), { tool_name: runTool, content }),
    ),
    tool("failed", { tool_name: runTool, status: "failed", content: report }),
    tool("pending", { tool_name: runTool, status: "running", content: report }),
    tool("input", { tool_name: runTool, input: report }),
    tool("other", { content: report }),
    prose("text", JSON.stringify(report)),
  ])
  expect(rows.flatMap(analysisRunsForRow)).toEqual([])
})

test("analysis cards distinguish a failed script from successful transport and preserve native input", () => {
  const tool_name = "mcp__llm4ad_autodesign__run_analysis_script"
  const rows = [
    tool("script", {
      tool_name,
      input: { script: "print(1)", label: "islands" },
      content: JSON.stringify({ status: "timed_out", duration_ms: 1200 }),
    }),
    tool("cache", {
      tool_name,
      input: { script_id: "prior" },
      content: { status: "completed", cached: true, label: "scores" },
    }),
    tool("cancel", { tool_name, content: { status: "cancelled" } }),
    tool("other", { content: { status: "failed" } }),
  ]
  const [group] = projectAgentElements(rows)
  if (group.kind !== "tools") throw new Error("Expected a tool group")
  expect(group.calls.map((call) => call.status)).toEqual([
    "failed",
    "completed",
    "cancelled",
    "completed",
  ])
  expect(group.calls[0].analysis).toMatchObject({
    timedOut: true,
    label: "islands",
    script: "print(1)",
    durationMs: 1200,
  })
  expect(group.calls[1].analysis).toMatchObject({
    cached: true,
    label: "scores",
  })
  expect(group.calls[3].analysis).toBeUndefined()
  expect(rows.every((entry) => entry.status === "completed")).toBe(true)
})

test("one visual run preserves unknown, root and unlinked source ownership separately", () => {
  const nodes = projectAgentElements([
    tool("unknown", { parent_tool_use_id: undefined }),
    tool("root", { parent_tool_use_id: null }),
    tool("child", { parent_tool_use_id: "verified-spawn" }),
  ])
  expect(nodes).toHaveLength(1)
  if (nodes[0].kind !== "tools") throw new Error("Expected visual run")
  expect(nodes[0].calls.map((call) => call.parentToolUseId)).toEqual([
    undefined,
    null,
    "verified-spawn",
  ])
  expect(nodes[0].parentToolUseId).toBeUndefined()
  expect(
    projectAgentElements([
      tool("unknown-a", { parent_tool_use_id: undefined }),
      tool("unknown-b", { parent_tool_use_id: undefined }),
    ]),
  ).toHaveLength(1)
})

test("confirmed roots fold mixed tools and explicit agent IDs can establish missing parent scope", () => {
  expect(
    projectAgentElements([tool("a"), tool("b", { tool_name: "Bash" })]),
  ).toHaveLength(1)
  expect(
    projectAgentElements([
      tool("a", { parent_tool_use_id: undefined, agent_id: "verified-agent" }),
      tool("b", { parent_tool_use_id: undefined, agent_id: "verified-agent" }),
    ]),
  ).toHaveLength(1)
})

test("legacy pairing enriches missing parent metadata but never replaces confirmed root with a child", () => {
  const conflicting = projectAgentElements([
    tool("call", { parent_tool_use_id: null }),
    tool("conflicting-result", {
      tool_use_id: "call",
      kind: "tool_result",
      parent_tool_use_id: "child",
    }),
  ])
  expect(conflicting).toHaveLength(1)
  if (conflicting[0].kind !== "tools") throw new Error("Expected visual run")
  expect(conflicting[0].calls).toHaveLength(2)
  expect(conflicting[0].calls.map((call) => call.messageIds)).toEqual([
    ["call"],
    ["conflicting-result"],
  ])
  expect(conflicting[0].calls.map((call) => call.parentToolUseId)).toEqual([
    null,
    "child",
  ])
  expect(
    projectAgentElements([
      tool("call", { parent_tool_use_id: undefined }),
      tool("result", {
        tool_use_id: "call",
        kind: "tool_result",
        parent_tool_use_id: null,
      }),
      tool("next", { parent_tool_use_id: null }),
    ]),
  ).toHaveLength(1)
})

test("verified nested task ownership is retained without inventing cyclic hierarchies", () => {
  const rows: AgentMessage[] = [
    tool("parent-spawn", { tool_name: "Agent" }),
    {
      id: "parent",
      role: "assistant",
      kind: "agent",
      turn_id: "turn-one",
      task_id: "parent",
      task_type: "local_agent",
      tool_use_id: "parent-spawn",
      parent_tool_use_id: null,
    },
    tool("child-spawn", {
      tool_name: "Agent",
      parent_tool_use_id: "parent-spawn",
    }),
    {
      id: "child",
      role: "assistant",
      kind: "agent",
      turn_id: "turn-one",
      task_id: "child",
      task_type: "local_agent",
      tool_use_id: "child-spawn",
      parent_tool_use_id: "parent-spawn",
    },
    tool("grandchild-read", { parent_tool_use_id: "child-spawn" }),
  ]
  const nodes = projectAgentElements(rows)
  expect(nodes).toHaveLength(1)
  const parent = nodes[0]
  if (parent.kind !== "task") throw new Error("Expected parent task")
  expect(parent.children[0].kind).toBe("task")
  expect(agentElementMemberRows(nodes).get("grandchild-read")).toBe(0)
  const cycle = projectAgentElements([
    {
      id: "a",
      role: "assistant",
      kind: "agent",
      turn_id: "turn-one",
      tool_use_id: "spawn-a",
      parent_tool_use_id: "spawn-b",
    },
    {
      id: "b",
      role: "assistant",
      kind: "agent",
      turn_id: "turn-one",
      tool_use_id: "spawn-b",
      parent_tool_use_id: "spawn-a",
    },
  ])
  expect(cycle).toHaveLength(2)
})

test("a visual run ignores missing and alternating unlinked parent metadata without changing attribution", () => {
  const records = [
    tool("unknown-parent", { parent_tool_use_id: undefined }),
    tool("child-a-first", {
      tool_name: "Grep",
      parent_tool_use_id: "unlinked-a",
    }),
    tool("child-b", { tool_name: "Bash", parent_tool_use_id: "unlinked-b" }),
    tool("child-a-second", { parent_tool_use_id: "unlinked-a" }),
  ]
  const original = JSON.stringify(records)
  const nodes = projectAgentElements(records)
  expect(nodes).toHaveLength(1)
  if (nodes[0].kind !== "tools") throw new Error("Expected one visual run")
  expect(nodes[0].calls.map((call) => call.callId)).toEqual(
    records.map((row) => row.id),
  )
  expect(nodes[0].calls.map((call) => call.parentToolUseId)).toEqual([
    undefined,
    "unlinked-a",
    "unlinked-b",
    "unlinked-a",
  ])
  expect(JSON.stringify(records)).toBe(original)
})

test("run, single-call and thought disclosure keys stay independent across regrouping", () => {
  const single = projectAgentElements([tool("call")])[0]
  expect(single.kind).toBe("tool")
  expect(elementExpansionKeys(single)).toEqual(["call:turn-one:call"])
  const run = projectAgentElements([tool("call"), tool("other")])[0]
  expect(elementExpansionKeys(run)).toEqual([
    "run-member:turn-one:call",
    "run-member:turn-one:other",
  ])
  const thoughts = projectAgentElements([
    {
      id: "first-thought",
      role: "assistant",
      kind: "thinking",
      turn_id: "turn-one",
      parent_tool_use_id: null,
    },
    {
      id: "second-thought",
      role: "assistant",
      kind: "thinking",
      turn_id: "turn-one",
      parent_tool_use_id: null,
    },
  ])
  expect(thoughts).toHaveLength(2)
  expect(elementExpansionKeys(thoughts[0])).toEqual([
    "thought:turn-one:first-thought",
  ])
  expect(elementExpansionKeys(thoughts[1])).toEqual([
    "thought:turn-one:second-thought",
  ])
})

test("pending questions lift outside their verified task while task calls remain independent leaves", () => {
  const nodes = projectAgentElements([
    tool("spawn", { tool_name: "Agent", ordinal: 1 }),
    {
      id: "task",
      role: "assistant",
      kind: "agent",
      task_id: "child",
      task_type: "local_agent",
      tool_use_id: "spawn",
      turn_id: "turn-one",
      content: "Verify the evidence",
      ordinal: 2,
    },
    tool("child-a", { parent_tool_use_id: "spawn", ordinal: 3 }),
    {
      id: "ask-row",
      role: "assistant",
      turn_id: "turn-one",
      parent_tool_use_id: "spawn",
      ordinal: 4,
      interaction: {
        id: "question",
        tool_name: "AskUserQuestion",
        turn_id: "turn-one",
        parent_tool_use_id: "spawn",
        state: "pending",
        input: { questions: [] },
      },
    },
    tool("child-b", { parent_tool_use_id: "spawn", ordinal: 5 }),
  ])
  const task = nodes.find((node) => node.kind === "task")
  const question = nodes.find((node) => node.kind === "interaction")
  expect(question).toBeDefined()
  if (question?.kind !== "interaction" || task?.kind !== "task")
    throw new Error("Expected task and lifted question")
  expect(question.ownerLabel).toBe("Verify the evidence")
  expect(task.children.map((node) => node.kind)).toEqual(["tool", "tool"])
  expect(agentElementMemberRows(nodes).get("child-a")).toBe(
    agentElementMemberRows(nodes).get("task"),
  )
  expect(agentElementMemberRows(nodes).get("ask-row")).not.toBe(
    agentElementMemberRows(nodes).get("task"),
  )
})

test("native Agent result identities recover legacy task launches, 46/51 child steps and complete results", () => {
  const records = subagentFixture.messages as AgentMessage[]
  const before = JSON.stringify(records)
  const nodes = projectAgentElements(records)
  const tasks = nodes.filter((node) => node.kind === "task")
  expect(tasks).toHaveLength(2)
  for (const [index, task] of tasks.entries()) {
    const suffix = index === 0 ? "a" : "b"
    expect(task.spawnCallId).toBe(`verified-launch-${suffix}`)
    expect(task.taskType).toBeUndefined()
    expect(task.message.tool_use_id).toBeUndefined()
    expect(task.children).toHaveLength(index === 0 ? 46 : 51)
    expect(task.presentation?.kind).toBe("subagent")
    expect(task.presentation?.kindSource).toBe("native-agent-tool-result")
    expect(task.presentation?.result?.source).toBe("native-agent-tool-result")
    expect(task.presentation?.result?.text).toContain(
      `FINAL-RESULT-${suffix.toUpperCase()}`,
    )
    expect(task.presentation?.result?.text).not.toContain(
      "Original full synthetic launch prompt",
    )
    expect(agentElementMemberRows(nodes).get(task.launch!.id)).toBe(
      agentElementMemberRows(nodes).get(task.id),
    )
  }
  expect(JSON.stringify(records)).toBe(before)
})

test("Agent result fallback refuses unrelated, conflicting, malformed or ambiguous native evidence", () => {
  const records = subagentFixture.messages as AgentMessage[]
  const originalLaunch = records.find((row) => row.id === "launch-row-a")!
  const originalTask = records.find((row) => row.id === "task-row-a")!
  const invalid = [
    { ...originalLaunch, tool_name: "mcp__untrusted__Agent" },
    { ...originalLaunch, tool_name: "Read" },
    { ...originalLaunch, status: "failed" },
    { ...originalLaunch, turn_id: "foreign-turn" },
    { ...originalLaunch, content: "{not json}" },
    {
      ...originalLaunch,
      content: JSON.stringify({
        agentId: "verified-agent-a",
        status: "async_launched",
        content: [{ type: "text", text: "Not a terminal result" }],
      }),
    },
    {
      ...originalLaunch,
      content: JSON.stringify({
        agentId: "verified-agent-a",
        status: "completed",
        content: "Unrecognized content shape",
      }),
    },
    {
      ...originalLaunch,
      content: JSON.stringify({
        agentId: "",
        status: "completed",
        content: [{ type: "text", text: "Missing identity" }],
      }),
    },
  ]
  for (const launch of invalid) {
    const task = projectAgentElements([launch, originalTask]).find(
      (node) => node.kind === "task",
    )!
    expect(task.launch).toBeUndefined()
    expect(task.presentation?.result).toBeUndefined()
  }
  const ambiguous = projectAgentElements([
    originalLaunch,
    { ...originalLaunch, id: "second-launch", tool_use_id: "another-launch" },
    originalTask,
  ]).find((node) => node.kind === "task")!
  expect(ambiguous.launch).toBeUndefined()
  const explicit = projectAgentElements([
    originalLaunch,
    { ...originalTask, tool_use_id: "authoritative-other-launch" },
  ]).find((node) => node.kind === "task")!
  expect(explicit.spawnCallId).toBe("authoritative-other-launch")
  expect(explicit.launch).toBeUndefined()
  expect(explicit.presentation?.result).toBeUndefined()
})

test("the native anonymized positive fixture recovers all identities and leaves the old unlinked fixture unchanged", () => {
  const before = JSON.stringify(nativePositive)
  const positive = projectAgentElements(
    nativePositive.messages as AgentMessage[],
  )
  const negative = projectAgentElements(
    nativeNegative.messages as AgentMessage[],
  )
  const tasks = positive.filter((node) => node.kind === "task")
  expect(tasks.map((task) => task.children.length)).toEqual([46, 51])
  expect(tasks.map((task) => task.taskType)).toEqual([undefined, undefined])
  const calls: string[] = []
  const visit = (nodes: typeof positive) => {
    for (const node of nodes) {
      if (node.kind === "tool") calls.push(node.call.callId!)
      if (node.kind === "tools")
        calls.push(...node.calls.map((call) => call.callId!))
      if (node.kind === "task") {
        if (node.launch) calls.push(node.launch.callId!)
        visit(node.children)
      }
    }
  }
  visit(positive)
  const originalIds = nativePositive.messages
    .filter((message) => message.kind === "tool")
    .map((message) => message.tool_use_id)
  expect(calls).toHaveLength(112)
  expect(new Set(calls)).toEqual(new Set(originalIds))
  const members = agentElementMemberRows(positive)
  for (const task of tasks) {
    expect(members.get(task.launch!.callId!)).toBe(members.get(task.id))
    expect(task.presentation?.result?.text).toBe(
      JSON.parse(task.launch!.content as string)
        .content.map((block: { text: string }) => block.text)
        .join("\n\n"),
    )
    expect(task.children.map((child) => child.ordinal)).toEqual(
      task.children.map((child) => child.ordinal).sort((a, b) => a - b),
    )
  }
  for (const task of negative.filter((node) => node.kind === "task")) {
    expect(task.children).toHaveLength(0)
    expect(task.presentation?.kind).toBe("task")
    expect(task.presentation?.result).toBeUndefined()
  }
  expect(JSON.stringify(nativePositive)).toBe(before)
})
