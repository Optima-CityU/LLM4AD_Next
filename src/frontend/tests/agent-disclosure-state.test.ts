import { expect, test } from "vitest"
import {
  agentReadingDisclosureKeys,
  elementExpansionKeys,
  mergeAgentDisclosureOverrides,
  settledAgentDisclosureKeys,
} from "../src/components/AgentBridge/agentDisclosureState"
import {
  type AgentElementNode,
  projectAgentElements,
} from "../src/components/AgentBridge/agentElementsModel"
import type { AgentMessage } from "../src/lib/agentBridge"

function run(status = "completed", count = 2, turn = "turn-a") {
  return projectAgentElements(
    Array.from(
      { length: count },
      (_, index): AgentMessage => ({
        id: `call-${index}`,
        role: "assistant",
        kind: "tool",
        turn_id: turn,
        tool_use_id: `call-${index}`,
        tool_name: "Read",
        parent_tool_use_id: null,
        status,
      }),
    ),
  )[0]
}

function resolved(
  node: AgentElementNode,
  overrides: ReadonlyMap<string, boolean>,
) {
  let value: boolean | undefined
  const keys = elementExpansionKeys(node)
  for (const [key, open] of overrides) if (keys.includes(key)) value = open
  return value
}

test("reading keeps a settled automatic run open and a manual close still wins", () => {
  const node = run()
  const keys = elementExpansionKeys(node)
  const settled = settledAgentDisclosureKeys([node], new Set())
  const reading = new Set(keys)
  expect(
    resolved(node, mergeAgentDisclosureOverrides(settled, reading, new Map())),
  ).toBe(true)
  expect(
    resolved(
      node,
      mergeAgentDisclosureOverrides(
        settled,
        reading,
        new Map([[keys[0], false]]),
      ),
    ),
  ).toBe(false)
})

test("a settled run stays closed when another call starts but a different turn has its own default", () => {
  const old = run()
  const settled = settledAgentDisclosureKeys([old], new Set())
  const continued = run("running", 3)
  expect(
    resolved(
      continued,
      mergeAgentDisclosureOverrides(settled, new Set(), new Map()),
    ),
  ).toBe(false)
  const other = run("running", 3, "turn-b")
  expect(
    resolved(
      other,
      mergeAgentDisclosureOverrides(settled, new Set(), new Map()),
    ),
  ).toBeUndefined()
})

test("a new live group has its normal automatic default until it actually settles", () => {
  const node = run("running")
  expect(settledAgentDisclosureKeys([node], new Set()).size).toBe(0)
  const unknown = run(undefined as unknown as string)
  if (unknown.kind !== "tools") throw new Error("Expected tools")
  unknown.calls.forEach((call) => {
    call.status = undefined
  })
  expect(settledAgentDisclosureKeys([unknown], new Set()).size).toBe(0)
})

test("returning to latest releases only reading protection and preserves explicit manual open", () => {
  const node = run()
  const keys = elementExpansionKeys(node)
  const settled = settledAgentDisclosureKeys([node], new Set())
  expect(
    resolved(
      node,
      mergeAgentDisclosureOverrides(settled, new Set(), new Map()),
    ),
  ).toBe(false)
  expect(
    resolved(
      node,
      mergeAgentDisclosureOverrides(
        settled,
        new Set(),
        new Map([[keys[1], true]]),
      ),
    ),
  ).toBe(true)
})

test("removed branch keys are discarded while retained activity aliases keep their closed default", () => {
  const node = run()
  const old = new Set([...elementExpansionKeys(node), "removed-branch"])
  const next = settledAgentDisclosureKeys([run("running", 3)], old)
  expect(next.has("removed-branch")).toBe(false)
  expect([...next]).toEqual(elementExpansionKeys(node))
})

test("a reading single call protects its new run ancestor after adjacent calls regroup", () => {
  const single = run("completed", 1)
  const reading = new Set(elementExpansionKeys(single))
  const grouped = run("completed", 2)
  const settled = settledAgentDisclosureKeys([grouped], new Set())
  const protectedKeys = agentReadingDisclosureKeys([grouped], reading)
  expect(
    resolved(
      grouped,
      mergeAgentDisclosureOverrides(settled, protectedKeys, new Map()),
    ),
  ).toBe(true)
  const manualClose = new Map([[elementExpansionKeys(grouped)[0], false]])
  expect(
    resolved(
      grouped,
      mergeAgentDisclosureOverrides(settled, protectedKeys, manualClose),
    ),
  ).toBe(false)
})
