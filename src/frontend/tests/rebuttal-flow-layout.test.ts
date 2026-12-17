import assert from "node:assert/strict"
import { test } from "node:test"

import {
  type FlowBranch,
  type FlowPoint,
  flowViewport,
  layoutRebuttalFlow,
  revealFlowNode,
} from "../src/lib/rebuttalFlowLayout.ts"

const report = (id: string, children: FlowPoint[] = []): FlowBranch => ({
  id,
  title: "Anonymous",
  subtitle: "Review",
  children,
})
const point = (
  id: string,
  status: FlowPoint["status"] = "todo",
): FlowPoint => ({ id, code: "R1.1", title: "Question", status })
const input = [
  report("report:1", [point("pending:first"), point("entry:next", "done")]),
  report("report:11", [
    point("entry:other", "check"),
    point("entry:last", "stale"),
  ]),
  report("shared-group", [point("shared", "done")]),
]
const desktop = { width: 730, height: 585 }
const phone = { width: 320, height: 383 }

const summary = (
  id: string,
  status: FlowPoint["status"] = "done",
): FlowPoint => ({
  id: `summary:${id}`,
  kind: "summary",
  code: "",
  title: "View summary",
  status,
})
const chair = { id: "ac", title: "Reply to the AC", stale: false }
const reviewed = [
  report("r1", [point("first", "done"), summary("r1")]),
  report("r2", [point("next"), point("last"), summary("r2", "stale")]),
]

test("summary actions highlight their own reviewer without adding to the point count", () => {
  const boxes = layoutRebuttalFlow(
    reviewed,
    false,
    "summary:r2",
    new Set(),
    new Map(),
  )
  assert.deepEqual(
    boxes.flatMap(({ card }) => (card.kind === "branch" ? [card.count] : [])),
    [1, 2],
  )
  assert.deepEqual(
    boxes.filter((box) => box.highlighted).map((box) => box.id),
    ["r2", "summary:r2"],
  )
  const action = boxes.find((box) => box.id === "summary:r2")!
  assert.equal(action.source, "r2")
  assert.deepEqual(action.card, summary("r2", "stale"))
  assert.equal(
    boxes.some((box) => box.card.kind === "chair"),
    false,
  )
})

test("the AC letter follows the tallest branch and links only visible summaries", () => {
  for (const [folded, summaries] of [
    [[], ["summary:r1", "summary:r2"]],
    [["r2"], ["summary:r1"]],
    [["r1", "r2"], []],
  ] as const) {
    const boxes = layoutRebuttalFlow(
      reviewed,
      false,
      chair.id,
      new Set(folded),
      new Map(),
      chair,
    )
    const last = boxes[boxes.length - 1]
    assert.equal(last.id, chair.id)
    assert.equal(last.highlighted, true)
    assert.deepEqual(last.card, {
      ...chair,
      kind: "chair",
      summaryIds: summaries,
    })
    assert.equal(
      last.position.x + last.width / 2,
      boxes[0].position.x + boxes[0].width / 2,
    )
    for (const box of boxes.slice(0, -1))
      assert(last.position.y > box.position.y + box.height)
  }
})

test("compact AC uses the last visible summary, stays readable and respects keyboard reveal", () => {
  const boxes = layoutRebuttalFlow(
    reviewed,
    true,
    "paper",
    new Set(),
    new Map(),
    { ...chair, stale: true },
  )
  const last = boxes[boxes.length - 1]
  assert.equal(last.card.kind, "chair")
  assert.equal(last.card.stale, true)
  assert.deepEqual(last.card.summaryIds, ["summary:r2"])
  for (const [i, box] of boxes.entries()) {
    if (i)
      assert(box.position.y > boxes[i - 1].position.y + boxes[i - 1].height)
  }
  const initial = flowViewport(boxes, phone, true)
  const view = revealFlowNode(initial, last, phone)
  assert.equal(view.zoom, initial.zoom)
  assert(view.y + (last.position.y + last.height) * view.zoom <= phone.height)
})

test("a saved fold cannot hide the only summary or leave a dangling AC link", () => {
  const boxes = layoutRebuttalFlow(
    [report("r", [summary("r", "check")]), report("other", [summary("r")])],
    false,
    "paper",
    new Set(["r"]),
    new Map(),
    chair,
  )
  assert.deepEqual(
    boxes.map((box) => box.id),
    ["paper", "r", "summary:r", "other", chair.id],
  )
  const branch = boxes[1].card
  assert.equal(branch.kind, "branch")
  assert.equal(branch.count, 0)
  assert.equal(branch.folded, false)
  const last = boxes[boxes.length - 1].card
  assert.equal(last.kind, "chair")
  assert.deepEqual(last.summaryIds, ["summary:r"])
})

test("summary and AC drag positions survive updates without moving siblings", () => {
  const move = new Map([
    ["summary:r1", { x: 55, y: 600 }],
    [chair.id, { x: 90, y: 700 }],
  ])
  const initial = layoutRebuttalFlow(
    reviewed,
    false,
    "paper",
    new Set(),
    new Map(),
    chair,
  )
  const summaryOnly = layoutRebuttalFlow(
    reviewed,
    false,
    "summary:r1",
    new Set(),
    new Map([["summary:r1", { x: 55, y: 600 }]]),
    chair,
  )
  assert.deepEqual(
    summaryOnly[summaryOnly.length - 1].position,
    initial[initial.length - 1].position,
  )
  const moved = layoutRebuttalFlow(reviewed, false, chair.id, new Set(), move, {
    ...chair,
    stale: true,
  })
  for (const box of initial) {
    assert.deepEqual(
      moved.find((node) => node.id === box.id)?.position,
      move.get(box.id) ?? box.position,
    )
  }
  const view = flowViewport(moved, desktop, false, true)
  assert(
    view.y + (700 + moved[moved.length - 1].height) * view.zoom <=
      desktop.height,
  )
})

test("empty and unparsed workspaces do not invent response points", () => {
  const empty = layoutRebuttalFlow([], false, "paper", new Set(), new Map())
  assert.deepEqual(
    empty.map((box) => box.id),
    ["paper"],
  )
  const before = layoutRebuttalFlow(
    [report("r")],
    false,
    "r",
    new Set(),
    new Map(),
  )
  assert.deepEqual(before[1].card, {
    kind: "branch",
    title: "Anonymous",
    subtitle: "Review",
    folded: false,
    count: 0,
  })
  assert.equal(before[1].source, "paper")
})

test("opaque IDs select only the exact path across same-labelled branches", () => {
  const nodes = layoutRebuttalFlow(
    input,
    false,
    "entry:other",
    new Set(),
    new Map(),
  )
  assert.deepEqual(
    nodes.filter((n) => n.highlighted).map((n) => n.id),
    ["report:11", "entry:other"],
  )
  assert.equal(nodes.find((n) => n.id === "shared")?.source, "shared-group")
  assert.deepEqual(
    nodes.flatMap(({ card }) => (card.kind === "point" ? [card.status] : [])),
    ["todo", "done", "check", "stale", "done"],
  )
})

test("late publications replace pending rows and merge replayed IDs without reparenting folded children", () => {
  const first = report("report:1", [
    point("reply:new", "check"),
    point("entry:next", "done"),
  ])
  const replay = [
    first,
    first,
    report("report:11", [
      point("reply:new", "stale"),
      point("entry:11", "done"),
    ]),
  ]
  const folded = layoutRebuttalFlow(
    replay,
    false,
    "reply:new",
    new Set(["report:1"]),
    new Map(),
  )
  assert.deepEqual(
    folded.map((node) => node.id),
    ["paper", "report:1", "report:11", "entry:11"],
  )
  assert.equal(folded[1].highlighted, true)
  const visible = layoutRebuttalFlow(
    replay,
    false,
    "reply:new",
    new Set(),
    new Map(),
  )
  assert.deepEqual(
    visible.map((node) => node.id),
    ["paper", "report:1", "reply:new", "entry:next", "report:11", "entry:11"],
  )
  assert.equal(visible[2].source, "report:1")
  assert.equal(first.children.length, 2)
})

test("dragged siblings retain their own positions across arrival, fold and reorder until auto layout", () => {
  const move = new Map([
    ["report:1", { x: -82, y: 123 }],
    ["entry:next", { x: 35, y: 475 }],
  ])
  const initial = layoutRebuttalFlow(
    input,
    false,
    "paper",
    new Set(),
    new Map(),
  )
  const dragged = layoutRebuttalFlow(input, false, "paper", new Set(), move)
  for (const node of initial) {
    assert.deepEqual(
      dragged.find((n) => n.id === node.id)?.position,
      move.get(node.id) ?? node.position,
    )
  }
  const newer = [
    input[1],
    report("report:1", [point("added"), point("entry:next", "stale")]),
  ]
  const hidden = layoutRebuttalFlow(
    newer,
    false,
    "paper",
    new Set(["report:1"]),
    move,
  )
  assert(!hidden.some((n) => n.id === "entry:next"))
  const reopened = layoutRebuttalFlow(newer, false, "paper", new Set(), move)
  assert.deepEqual(
    reopened.find((n) => n.id === "entry:next")?.position,
    move.get("entry:next"),
  )
  const reset = layoutRebuttalFlow(newer, false, "paper", new Set(), new Map())
  assert.notDeepEqual(
    reset.find((n) => n.id === "entry:next")?.position,
    move.get("entry:next"),
  )
})

test("desktop geometry matches the approved three-column board and fits moved nodes", () => {
  const boxes = layoutRebuttalFlow(input, false, "paper", new Set(), new Map())
  assert.deepEqual(boxes[0].position, { x: 284, y: 0 })
  assert.deepEqual(boxes[1].position, { x: 0, y: 70 })
  assert.deepEqual(boxes[2].position, { x: 22, y: 132 })
  assert.equal(Math.round(flowViewport(boxes, desktop, false).zoom * 100), 83)
  const moved = layoutRebuttalFlow(
    input,
    false,
    "paper",
    new Set(),
    new Map([["paper", { x: -303, y: -198 }]]),
  )
  const { x, y, zoom } = flowViewport(moved, desktop, false, true)
  for (const box of moved) {
    assert(x + box.position.x * zoom >= 0 && y + box.position.y * zoom >= 0)
    assert(x + (box.position.x + box.width) * zoom <= desktop.width)
    assert(y + (box.position.y + box.height) * zoom <= desktop.height - 12)
  }
})

test("a narrow canvas starts at readable width, stacks expanded branches, and fits the full overview on demand", () => {
  const cards = layoutRebuttalFlow(input, true, "paper", new Set(), new Map())
  const initial = flowViewport(cards, phone, true)
  assert.equal(initial.x, 16)
  assert.equal(initial.y, 22)
  assert.equal(Math.round(initial.zoom * 100), 108)
  const view = flowViewport(cards, phone, true, true)
  for (const [i, card] of cards.entries()) {
    if (i)
      assert(card.position.y > cards[i - 1].position.y + cards[i - 1].height)
    assert(view.y + (card.position.y + card.height) * view.zoom <= phone.height)
  }
  const folded = layoutRebuttalFlow(
    input,
    true,
    "paper",
    new Set(["report:1"]),
    new Map(),
  )
  assert.equal(folded[2].id, "report:11")
  assert(folded[2].position.y < cards[4].position.y)
})

test("long reviews open on a readable paper root while explicit fit includes every point", () => {
  const rows = [
    report(
      "long",
      Array.from({ length: 25 }, (_, i) => point(`point:${i}`)),
    ),
  ]
  const boxes = layoutRebuttalFlow(rows, false, "paper", new Set(), new Map())
  const initial = flowViewport(boxes, desktop, false)
  assert(initial.zoom >= 0.75)
  assert(initial.y >= 0 && initial.y + 62 * initial.zoom <= desktop.height)
  const all = flowViewport(boxes, desktop, false, true)
  const last = boxes[boxes.length - 1]
  assert(
    all.y + (last.position.y + last.height) * all.zoom <= desktop.height - 12,
  )
})

test("a shortened graph reveals the active response without changing the reader's zoom", () => {
  const sizes = [
    { width: 650, height: 150 },
    { width: 320, height: 176 },
  ]
  for (const size of sizes) {
    const narrow = size.width < 400
    const boxes = layoutRebuttalFlow(
      input,
      narrow,
      "shared",
      new Set(),
      new Map(),
    )
    const view = flowViewport(boxes, size, narrow)
    const last = boxes.find((box) => box.id === "entry:last")!
    const next = revealFlowNode(view, last, size)
    assert.equal(next.zoom, view.zoom)
    assert(next.y < view.y)
    assert(
      next.y + (last.position.y + last.height) * next.zoom <=
        size.height - 9.99,
    )
    assert(
      next.x + (last.position.x + last.width) * next.zoom <= size.width - 9.99,
    )
    assert.deepEqual(revealFlowNode(next, last, size), next)
  }
})
