import assert from "node:assert/strict"
import { test } from "node:test"
import {
  historyDiff,
  historyFiles,
  historyParameters,
  parentComparison,
  verifiedText,
  versionLayout,
} from "../src/components/AutoDesign/DesignHistoryModel.ts"
import type {
  DesignJournal,
  DesignJournalEvent,
  DesignJournalVariant,
} from "../src/lib/autoDesignStudio.ts"

const file = { path: "score.py", sha256: "abc", size: 10 }
const base: DesignJournalEvent = {
  id: "base",
  workspace_id: "workspace",
  task_id: "root",
  kind: "edit",
  created_at: "2026-01-01T00:00:00Z",
  previous_event_id: null,
  project_path: "draft/main",
  revision: "one",
  files: [
    file,
    { ...file, path: "README.md" },
    { ...file, path: "deleted.txt" },
  ],
  truncated: false,
  validation: null,
  config: { task: { steps: 10, penalty: null, weights: [2, 3] }, cache: false },
  details: {},
}
const current: DesignJournalEvent = {
  ...base,
  id: "latest",
  revision: "two",
  previous_event_id: "base",
  files: [
    { ...file, sha256: "changed" },
    { ...file, path: "README.md" },
    { ...file, path: "added.txt" },
  ],
  config: { cache: false, task: { steps: 20, weights: [2, 5] }, enabled: true },
}
test("Diff uses only an explicit linked predecessor, includes unchanged and removed paths", () => {
  const rows = historyFiles(current, base)
  assert.deepEqual(
    rows.map((r) => [r.path, r.status]),
    [
      ["added.txt", "added"],
      ["deleted.txt", "removed"],
      ["score.py", "modified"],
      ["README.md", "unchanged"],
    ],
  )
  assert.equal(rows[1].before, base.files[2])
  assert.equal(rows[1].after, undefined)
  assert.equal(rows[2].before, file)
  for (const prior of [undefined, { ...base, id: "unrelated" }]) {
    assert.deepEqual(
      historyFiles(current, prior).map((row) => row.status),
      ["recorded", "recorded", "recorded"],
    )
  }
})

test("An incomplete or absent manifest cannot prove additions or deletions", () => {
  for (const partial of [{ truncated: true }, { revision: null }]) {
    for (const rows of [
      historyFiles({ ...current, ...partial }, base),
      historyFiles(current, { ...base, ...partial }),
    ]) {
      assert.ok(
        rows.every((row) => row.status !== "removed" && row.status !== "added"),
      )
      assert.equal(
        rows.find((row) => row.path === file.path)?.status,
        "modified",
      )
    }
  }
  assert.deepEqual(
    historyFiles({ ...current, revision: null, files: [] }, base),
    [],
  )
})

test("A snapshot response must match all three evidence identifiers, allowing empty text", () => {
  const snapshot = { ...file, event_id: "base", content: "" }
  assert.equal(verifiedText(snapshot, "base", file), "")
  for (const mismatch of [
    { event_id: "other" },
    { path: "different.py" },
    { sha256: "other" },
  ])
    assert.throws(() =>
      verifiedText({ ...snapshot, ...mismatch }, "base", file),
    )
})

test("Parameter diffs preserve zero, false, null, absent values and nested arrays", () => {
  assert.deepEqual(historyParameters(current, base), {
    compared: true,
    rows: [
      { key: "task.steps", before: 10, after: 20 },
      { key: "task.penalty", before: null, after: undefined },
      { key: "task.weights", before: [2, 3], after: [2, 5] },
      { key: "enabled", before: undefined, after: true },
    ],
  })
  assert.deepEqual(
    historyParameters({
      ...base,
      details: { changes: { steps: { before: 0, after: false } } },
    }),
    {
      compared: true,
      rows: [{ key: "steps", before: 0, after: false }],
    },
  )
  assert.equal(historyParameters(base).compared, false)
  assert.equal(
    historyParameters(current, { ...base, id: "unrelated" }).compared,
    false,
  )
  assert.deepEqual(historyParameters({ ...current, config: null }, base), {
    compared: false,
    rows: [],
  })
})

test("No speculative parent connection for unknown or cyclic roots. Every child remains reachable", () => {
  function version(id: string, parent_id: string | null): DesignJournalVariant {
    return {
      id,
      parent_id,
      name: id,
      tag: null,
      group_id: null,
      status: "completed",
      created_at: "",
      version_time: "",
    }
  }
  const layout = versionLayout([
    version("a", null),
    version("b", "a"),
    version("c", "a"),
    version("d", "c"),
    version("other", "unknown"),
    version("cycle", "cycle"),
  ])
  assert.equal(layout.nodes.length, 6)
  assert.equal(
    new Set(layout.nodes.map((n) => JSON.stringify(n.position))).size,
    6,
  )
  assert.deepEqual(layout.edges, [
    { source: "a", target: "b" },
    { source: "a", target: "c" },
    { source: "c", target: "d" },
  ])
})

test("Line changes retain surrounding Unicode and whitespace, preserve newlines, and bound large diffs", () => {
  assert.equal(
    historyDiff("abc\n δ\nend", "abc\nδ\nend"),
    "  abc\n-  δ\n+ δ\n  end",
  )
  assert.equal(historyDiff("a", "a\n"), "  a\n+ ")
  assert.equal(historyDiff("q\na\nq", "q\nb\nq"), "  q\n- a\n+ b\n  q")
  assert.equal(historyDiff("x\n".repeat(1200), "y\n".repeat(1200)), null)
  assert.equal(historyDiff("x\n".repeat(7000), ""), null)
})

test("Partial histories never compare files or configuration across projects or workspaces", () => {
  for (const prior of [
    { ...base, workspace_id: "foreign" },
    { ...base, project_path: "draft/unrelated" },
  ]) {
    assert.ok(
      historyFiles(current, prior).every((row) => row.status === "recorded"),
    )
    assert.equal(historyParameters(current, prior).compared, false)
  }
})

function recordedVersion(
  id: string,
  parent_id: string | null,
  event: DesignJournalEvent,
): DesignJournal {
  return {
    task_id: id,
    root_task_id: "root",
    source_task_id: id,
    workspace_id: event.workspace_id,
    provenance: "exact",
    truncated: false,
    variants: [
      {
        id,
        name: id,
        parent_id,
        group_id: "root",
        status: "completed",
        tag: null,
        created_at: event.created_at,
        version_time: event.created_at,
      },
    ],
    events: [{ ...event, task_id: id }],
  }
}

test("Parent comparison uses each version's latest exact manifest and config, independently of local predecessor and event deltas", () => {
  const parent = recordedVersion("root", null, base)
  const child = recordedVersion("child", "root", {
    ...current,
    workspace_id: "child-workspace",
    project_path: "draft/child",
    previous_event_id: "prior-child",
    details: { changes: { cache: { before: 1, after: 2 } } },
  })
  child.events.push({
    ...child.events[0],
    id: "later-graph",
    revision: null,
    kind: "graph",
    files: [],
  })
  const pair = parentComparison(child, parent)
  assert.ok(pair)
  assert.equal(pair.before.id, "base")
  assert.equal(pair.after.id, "latest")
  assert.deepEqual(pair.files.map((f) => f.status).sort(), [
    "added",
    "modified",
    "removed",
  ])
  assert.deepEqual(pair.parameters.rows.map((r) => r.key).sort(), [
    "enabled",
    "task.penalty",
    "task.steps",
    "task.weights",
  ])
  assert.equal(
    historyFiles(child.events[0], parent.events[0]).every(
      (f) => f.status === "recorded",
    ),
    true,
  )
})

test("Parent comparison rejects inherited, unrelated, truncated, missing and foreign snapshots", () => {
  const child = recordedVersion("child", "root", current)
  const parent = recordedVersion("root", null, base)
  for (const invalid of [
    { ...parent, task_id: "sibling" },
    { ...parent, root_task_id: "unrelated-family" },
    { ...parent, source_task_id: "other" },
    { ...parent, events: [] },
    { ...parent, events: [{ ...base, task_id: null }] },
    { ...parent, events: [{ ...base, truncated: true }] },
    { ...parent, events: [{ ...base, revision: null }] },
  ])
    assert.equal(parentComparison(child, invalid), undefined)
  assert.equal(
    parentComparison({ ...child, provenance: "inherited" }, parent),
    undefined,
  )
  assert.equal(
    parentComparison(
      { ...child, events: [{ ...current, task_id: "child", truncated: true }] },
      parent,
    ),
    undefined,
  )
})
