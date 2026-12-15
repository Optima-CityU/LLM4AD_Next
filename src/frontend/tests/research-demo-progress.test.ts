import assert from "node:assert/strict"
import { test } from "node:test"

import {
  demoKey,
  enterGuide,
  guideProgress,
  maxHistory,
  parseDemoSession,
  readDemoValue,
} from "../src/components/ResearchDemo/demoProgress.ts"
import {
  jumpTo,
  initial as proposal,
  completed as proposalDone,
  proposalSchema,
} from "../src/components/ResearchDemo/proposalExercise.ts"
import {
  checkpoint,
  initial as rebuttal,
  completed as rebuttalDone,
  revise,
} from "../src/components/ResearchDemo/rebuttalExercise.ts"

const instance = "a3cdc5fb-65ef-4e5b-8c9b-662e15149a29"
const workspace = `research-demo-${instance}`
const key = demoKey("one:user", "proposal", false)
const question = { user: "Please review", answer: "Ready", tools: ["Read"] }
const snapshot = (state: unknown, patch = {}) =>
  JSON.stringify({
    instance,
    state,
    paused: false,
    offset: 0,
    trail: [],
    turns: [],
    ...patch,
  })

function storage(): Storage {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    key: (i) => Array.from(items.keys())[i] ?? null,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, value) => {
      items.set(k, value)
    },
    removeItem: (k) => {
      items.delete(k)
    },
    clear: () => assert.fail("A restart must never clear the whole tab"),
  }
}

test("a visit, a pause or a transient selection never pretends to be progress", () => {
  assert.equal(guideProgress("proposal", null), null)
  for (const paused of [true, false]) {
    assert.equal(
      guideProgress("proposal", snapshot(proposal, { paused }))?.step,
      0,
    )
    assert.equal(
      guideProgress(
        "rebuttal",
        snapshot({ ...rebuttal, selected: "A" }, { paused }),
      )?.step,
      0,
    )
  }
  assert.equal(
    guideProgress(
      "proposal",
      snapshot(proposal, { trail: [{ state: proposal, offset: 0, count: 0 }] }),
    )?.step,
    0,
  )
})

test("proposal reports the current one-based stage, including its first real action and undoable jumps", () => {
  for (let step = 0; step < 5; step++) {
    const state = { ...proposal, ...jumpTo(step), started: true }
    assert.equal(guideProgress("proposal", snapshot(state))?.step, step + 1)
  }
  assert.equal(guideProgress("proposal", snapshot(proposalDone))?.step, 5)
  assert.equal(
    guideProgress(
      "proposal",
      snapshot(proposal, {
        trail: [{ state: proposalDone, count: 0, offset: 0 }],
      }),
    )?.step,
    1,
  )
})

test("rebuttal advances only with B.2 checked and all letters current, and reopens after revision", () => {
  for (let n = 1; n < 5; n++) {
    assert.equal(
      guideProgress("rebuttal", snapshot(checkpoint(n)))?.step,
      n + 1,
    )
  }
  assert.equal(guideProgress("rebuttal", snapshot(rebuttalDone))?.step, 5)
  const changed = revise(rebuttalDone, {
    kind: "write",
    id: "B.2",
    content: "Updated",
  })
  assert.equal(guideProgress("rebuttal", snapshot(changed))?.step, 3)
})

test("earlier v1 sessions without started or an instance still restore", () => {
  const raw = snapshot(
    { ...proposal, started: undefined, chosen: true },
    { instance: undefined },
  )
  const saved = parseDemoSession(raw, proposalSchema)
  assert.equal(saved?.state.started, false)
  assert.equal(saved?.instance, undefined)
  assert.equal(guideProgress("proposal", raw)?.step, 1)
})

test("invalid v1 checkpoints are rejected equally on the card and on reload", () => {
  for (const raw of [
    "{",
    snapshot(rebuttalDone),
    snapshot({ ...proposal, step: 5 }),
    snapshot({ ...proposal, applied: [1, 1] }),
    snapshot(proposalDone, { instance: "not-an-id" }),
    snapshot(proposalDone, { paused: "false" }),
    snapshot(proposalDone, { turns: [{ ...question, tools: [7] }] }),
    snapshot(proposalDone, { turns: Array(maxHistory + 1).fill(question) }),
    snapshot(proposalDone, { offset: 1 }),
    snapshot(proposalDone, {
      trail: [{ state: proposal, count: 1, offset: 0 }],
    }),
    snapshot(proposalDone, {
      trail: [{ state: proposal, count: 0, offset: 1 }],
    }),
    snapshot(proposalDone, {
      trail: [{ state: rebuttal, count: 0, offset: 0 }],
    }),
  ]) {
    assert.equal(guideProgress("proposal", raw), null)
    assert.equal(parseDemoSession(raw, proposalSchema), null)
  }
  assert.equal(
    guideProgress("rebuttal", snapshot({ ...rebuttalDone, checked: [] })),
    null,
  )
})

test("continue re-enables a paused guide without changing a turn, draft, instance or undo checkpoint", () => {
  const store = storage()
  const raw = snapshot(proposalDone, {
    paused: true,
    turns: [question],
    offset: 1,
    trail: [{ state: proposal, count: 0, offset: 0 }],
  })
  store.setItem(key, raw)
  store.setItem(`${key}:notes:S7`, "saved")
  assert.equal(guideProgress("proposal", raw)?.step, 5)
  assert.equal(parseDemoSession(raw, proposalSchema)?.paused, true)
  assert.equal(store.getItem(key), raw)
  assert.equal(
    enterGuide({ sessionStorage: store }, key, "proposal", raw),
    true,
  )
  const resumed = JSON.stringify({ ...JSON.parse(raw), paused: false })
  assert.equal(store.getItem(key), resumed)
  assert.equal(store.getItem(`${key}:notes:S7`), "saved")
  store.setItem = () => assert.fail("An active session needs no write")
  assert.equal(
    enterGuide({ sessionStorage: store }, key, "proposal", resumed),
    true,
  )
})

test("start enters an empty, unpaused guide after a first visit", () => {
  const store = storage()
  const paused = snapshot(proposal, { paused: true })
  store.setItem(key, paused)
  assert.equal(
    enterGuide({ sessionStorage: store }, key, "proposal", paused),
    true,
  )
  assert.equal(store.getItem(key), null)
})

test("restart only removes this user's guide, notes, and exact native workspace drafts", () => {
  assert.equal(key, "llm4ad:research-demo:v1:one%3Auser:proposal:guide:en")
  const store = storage()
  const raw = snapshot(proposalDone)
  const otherKeys = [
    demoKey("one:user", "proposal", false, true),
    demoKey("one:user", "rebuttal", false),
    demoKey("one:user", "proposal", true),
    demoKey("other", "proposal", false),
  ]
  const keep = [
    ...otherKeys.flatMap((k) => [
      k,
      `${k}:notes:time:S7:annotation-batches:v1`,
    ]),
    `${key}:notes-preview`,
    `paper-chapter-annotations:${workspace}-extra`,
    `paper-annotations:${workspace}-extra:attempt`,
    `paper-chapter-annotations:%`,
    `another-app:${workspace}`,
  ]
  const remove = [
    `${key}:notes:time:S7:annotation-batches:v1`,
    `${key}:notes:distance:S7:annotation-batches:v1`,
    `paper-chapter-annotations:${workspace}`,
    `paper-annotations:${workspace}:attempt`,
    `paper-annotations:${workspace}:attempt:submitted:1`,
    `paper-layout-attempt:${workspace}`,
    `paper-chapter-ai:${workspace}:S7`,
  ]
  store.setItem(key, raw)
  for (const k of [...keep, ...remove]) store.setItem(k, "saved")
  assert.equal(
    enterGuide({ sessionStorage: store }, key, "proposal", raw, true),
    true,
  )
  for (const k of [key, ...remove]) assert.equal(store.getItem(k), null, k)
  for (const k of keep) assert.equal(store.getItem(k), "saved", k)
})

test("rebuttal restart clears nested and legacy drafts by owner, never by a substring", () => {
  const store = storage()
  const k = demoKey("one:user", "rebuttal", true)
  const raw = snapshot(rebuttalDone)
  const base = JSON.stringify(["rebuttal", workspace, `${workspace}-source`])
  const draft = (value: string) =>
    `paper-chapter-annotations:${encodeURIComponent(value)}`
  const other = draft(
    JSON.stringify([JSON.stringify(["rebuttal", "another", workspace]), "B.2"]),
  )
  store.setItem(k, raw)
  store.setItem(draft(base), "old")
  store.setItem(draft(JSON.stringify([base, "rebuttal:B-2:response"])), "B.2")
  store.setItem(draft(JSON.stringify([base, "rebuttal:A-1:response"])), "A.1")
  store.setItem(other, "other")
  assert.equal(
    enterGuide({ sessionStorage: store }, k, "rebuttal", raw, true),
    true,
  )
  assert.equal(store.length, 1)
  assert.equal(store.getItem(other), "other")
})

test("a superseded page or confirmation cannot reset newer progress", () => {
  const store = storage()
  const latest = snapshot(proposalDone)
  store.setItem(key, latest)
  assert.equal(
    enterGuide({ sessionStorage: store }, key, "proposal", null),
    false,
  )
  assert.equal(
    enterGuide(
      { sessionStorage: store },
      key,
      "proposal",
      snapshot(proposal),
      true,
    ),
    false,
  )
  assert.equal(store.getItem(key), latest)
})

test("a tab that blocks storage can still start a fresh in-memory exercise", () => {
  const blocked = {
    get sessionStorage(): Storage {
      throw new Error("Private browsing")
    },
  }
  assert.equal(readDemoValue(blocked, key), null)
  assert.equal(enterGuide(blocked, key, "proposal", null), true)
  assert.equal(
    enterGuide(blocked, key, "proposal", snapshot(proposalDone), true),
    false,
  )
})

test("failed resume and reset writes leave a saved guide available for retry", () => {
  const store = storage()
  const raw = snapshot(proposalDone, { paused: true })
  store.setItem(key, raw)
  store.setItem = store.removeItem = () => {
    throw new Error("Storage unavailable")
  }
  for (const restart of [false, true]) {
    assert.equal(
      enterGuide({ sessionStorage: store }, key, "proposal", raw, restart),
      false,
    )
    assert.equal(readDemoValue({ sessionStorage: store }, key), raw)
  }
})
