import { expect, test } from "bun:test"
import {
  agentExecutionState,
  summarizeAgentExecutionStates,
} from "../src/components/AgentBridge/agentExecutionState"

test("interruption and failure summaries do not depend on completion order", () => {
  for (const states of [
    ["interrupted", "completed"],
    ["completed", "interrupted"],
    ["completed", "interrupted", "completed"],
  ])
    expect(summarizeAgentExecutionStates(states).status).toBe("interrupted")
  for (const states of [
    ["interrupted", "failed", "completed"],
    ["failed", "completed", "interrupted"],
  ]) {
    const result = summarizeAgentExecutionStates(states)
    expect(result.status).toBe("failed")
    expect(result.counts.get("interrupted")).toBe(1)
    expect(result.counts.get("failed")).toBe(1)
  }
})

test("active work remains active while terminal member outcomes remain countable", () => {
  const states = ["interrupted", "error", "completed", "running"]
  const before = [...states]
  const result = summarizeAgentExecutionStates(states)
  expect(result.status).toBe("running")
  expect(result.counts.get("interrupted")).toBe(1)
  expect(result.counts.get("failed")).toBe(1)
  expect(states).toEqual(before)
  expect(summarizeAgentExecutionStates([...states, "cancelling"]).status).toBe(
    "cancelling",
  )
})

test("missing and unfamiliar native states cannot become successful completion", () => {
  for (const states of [
    [],
    [undefined],
    ["completed", undefined],
    ["completed", "future_state"],
    ["__proto__"],
  ])
    expect(summarizeAgentExecutionStates(states).status).toBeUndefined()
  expect(summarizeAgentExecutionStates(["completed", "completed"]).status).toBe(
    "completed",
  )
  expect(
    summarizeAgentExecutionStates(["completed", undefined]).counts.get(
      "unknown",
    ),
  ).toBe(1)
})

test("native interruption, stop and cancellation remain distinct from failure", () => {
  for (const state of ["interrupted", "stopped", "cancelled"] as const) {
    expect(agentExecutionState(state)).toBe(state)
    expect(summarizeAgentExecutionStates([state, "completed"]).status).toBe(
      state,
    )
  }
  expect(agentExecutionState("error")).toBe("failed")
  expect(agentExecutionState("future_state")).toBeUndefined()
})
