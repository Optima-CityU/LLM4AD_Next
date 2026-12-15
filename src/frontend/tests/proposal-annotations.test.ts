import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, test } from "node:test"
import type {
  AnnotationDraft,
  AnnotationDraftItem,
} from "../src/lib/proposalAnnotations.ts"

class MemoryStorage implements Storage {
  values = new Map<string, string>()
  failRead = false
  failWrite = false
  ignoreWrite = false

  get length() {
    if (this.failRead) throw new Error("Storage unavailable")
    return this.values.size
  }
  key(index: number) {
    if (this.failRead) throw new Error("Storage unavailable")
    return [...this.values.keys()][index] ?? null
  }
  getItem(key: string) {
    if (this.failRead) throw new Error("Storage unavailable")
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string) {
    if (this.failWrite) throw new Error("Storage quota exceeded")
    if (!this.ignoreWrite) this.values.set(key, value)
  }
  removeItem(key: string) {
    if (this.failWrite) throw new Error("Storage unavailable")
    this.values.delete(key)
  }
  clear() {
    this.values.clear()
  }
}

const globals = ["window", "localStorage", "sessionStorage"] as const
let originals: Map<string, PropertyDescriptor | undefined>
let local: MemoryStorage
let session: MemoryStorage
let target: EventTarget

beforeEach(() => {
  originals = new Map(
    globals.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  )
  local = new MemoryStorage()
  session = new MemoryStorage()
  target = Object.assign(new EventTarget(), {
    localStorage: local,
    sessionStorage: session,
  })
  for (const [key, value] of [
    ["window", target],
    ["localStorage", local],
    ["sessionStorage", session],
  ] as const)
    Object.defineProperty(globalThis, key, { value, configurable: true })
})

afterEach(() => {
  for (const key of globals) {
    const descriptor = originals.get(key)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

const storageKey = (workspace: string) =>
  `paper-chapter-annotations:${encodeURIComponent(workspace)}`
const legacyKey = (workspace: string, path: string) =>
  `paper-chapter-ai:${encodeURIComponent(workspace)}:${encodeURIComponent(path)}`
const load = () =>
  import(
    new URL(
      `../src/lib/proposalAnnotations.ts?test=${randomUUID()}`,
      import.meta.url,
    ).href
  ) as Promise<typeof import("../src/lib/proposalAnnotations.ts")>

function item(fields: Partial<AnnotationDraftItem> = {}): AnnotationDraftItem {
  const result: AnnotationDraftItem = {
    id: randomUUID(),
    regionId: "proposal:chapter.md",
    path: "chapter.md",
    baseRevision: "captured-revision",
    selection: { start: 2, end: 6, original_text: "😀甲乙" },
    displayText: "😀甲乙",
    instruction: "  Keep the exact author instruction.\n",
    checked: true,
    stamp: "item-stamp",
    ...fields,
  }
  if (result.selection === undefined) delete result.selection
  return result
}

function draft(fields: Partial<AnnotationDraft> = {}): AnnotationDraft {
  return {
    items: [item()],
    instruction: "  Shared remark\n",
    stamp: "draft-stamp",
    ...fields,
  }
}

function legacy(fields: Record<string, unknown> = {}) {
  return {
    text: "  Older exact remark\n",
    scope: {
      revision: "older-captured-revision",
      selected: {
        selection: { start: 8, end: 12, original_text: "😀甲乙" },
        displayText: "😀甲乙",
      },
    },
    stamp: "legacy-stamp",
    ...fields,
  }
}

function storageEvent(key: string | null, value: string | null) {
  const event = new Event("storage")
  Object.defineProperties(event, {
    key: { value: key },
    newValue: { value },
    storageArea: { value: local },
  })
  target.dispatchEvent(event)
}

test("annotation drafts: snapshots stay stable and workspaces never share a draft", async () => {
  const api = await load()
  const empty = api.readProposalAnnotations("workspace one")
  assert.deepEqual(empty, { items: [], instruction: "", stamp: "initial" })
  assert.equal(api.readProposalAnnotations("workspace one"), empty)
  const saved = draft()
  api.writeProposalAnnotations("workspace one", saved)
  assert.deepEqual(api.readProposalAnnotations("workspace one"), saved)
  assert.equal(
    api.readProposalAnnotations("workspace one"),
    api.readProposalAnnotations("workspace one"),
  )
  assert.deepEqual(api.readProposalAnnotations("workspace two"), empty)
  assert.equal(session.getItem("manual-draft"), null)
  assert.equal(local.getItem("main-composer"), null)
})

test("annotation drafts: a real reply named research-demo-methods recovers and syncs across tabs", async () => {
  const api = await load()
  const regionId = "rebuttal:research-demo-methods:response"
  const base = JSON.stringify(["rebuttal", randomUUID(), randomUUID()])
  const scope = JSON.stringify([base, regionId])
  const name = storageKey(scope)
  const saved = draft({ items: [item({ regionId })] })
  local.setItem(name, JSON.stringify(saved))
  assert.deepEqual(api.readProposalAnnotations(scope), saved)

  const edited = { ...saved, stamp: "edited" }
  api.writeProposalAnnotations(scope, edited)
  assert.equal(local.getItem(name), session.getItem(name))
  session.clear()
  assert.deepEqual((await load()).readProposalAnnotations(scope), edited)

  const newer = { ...edited, instruction: "Another tab", stamp: "newer" }
  const raw = JSON.stringify({ schemaVersion: 1, draft: newer, sequence: 2 })
  let calls = 0
  const stop = api.subscribeProposalAnnotations(scope, () => calls++)
  local.setItem(name, raw)
  storageEvent(name, raw)
  assert.equal(calls, 1)
  assert.deepEqual(api.readProposalAnnotations(scope), newer)
  stop()
})

test("annotation drafts: proposal, legacy and nested demo scopes use only this session", async () => {
  const api = await load()
  const workspace = `research-demo-${randomUUID()}`
  const base = JSON.stringify(["rebuttal", workspace, null])
  const nested = JSON.stringify([
    JSON.stringify(["rebuttal", workspace, "source"]),
    "rebuttal:B-2:response",
  ])
  for (const scope of [workspace, base, nested]) {
    const name = storageKey(scope)
    const foreign = JSON.stringify(draft())
    local.setItem(name, foreign)
    session.setItem(legacyKey(scope, "old.md"), JSON.stringify(legacy()))
    assert.equal(api.readProposalAnnotations(scope).stamp, "initial")
    let calls = 0
    const stop = api.subscribeProposalAnnotations(scope, () => calls++)
    const saved = draft()
    api.writeProposalAnnotations(scope, saved)
    assert.equal(calls, 1)
    assert.equal(local.getItem(name), foreign)
    assert.deepEqual((await load()).readProposalAnnotations(scope), saved)
    storageEvent(name, foreign)
    assert.equal(calls, 1)
    stop()
  }
})

test("annotation drafts: malformed or unrelated scopes cannot claim a demo workspace", async () => {
  const api = await load()
  const workspace = `research-demo-${randomUUID()}`
  const base = JSON.stringify(["rebuttal", workspace, "source"])
  assert.equal(api.annotationWorkspace(`${storageKey(base)}%ZZ`), null)
  assert.equal(api.annotationWorkspace(`unrelated:${workspace}`), null)
  for (const scope of [
    `another-${workspace}`,
    JSON.stringify(["rebuttal", randomUUID(), workspace]),
    JSON.stringify(["other", workspace, null]),
    JSON.stringify(["rebuttal", workspace]),
    JSON.stringify(["rebuttal", workspace, 42]),
    JSON.stringify([base, { region: "B.2" }]),
    JSON.stringify([base, "B.2", "extra"]),
    JSON.stringify([base.slice(1), "B.2"]),
    base.slice(0, -1),
  ]) {
    const saved = draft()
    local.setItem(storageKey(scope), JSON.stringify(saved))
    assert.deepEqual(api.readProposalAnnotations(scope), saved, scope)
  }
})

test("annotation drafts: multiple chapters, unchecked items and follow-up identity survive reload", async () => {
  const api = await load()
  const saved = draft({
    parentBatchId: randomUUID(),
    items: [
      item(),
      item({
        path: "中文/方法.md",
        regionId: "proposal:中文/方法.md",
        checked: false,
        selection: undefined,
        displayText: "Entire chapter",
      }),
    ],
  })
  api.writeProposalAnnotations("workspace:中文", saved)
  const reloaded = await load()
  assert.deepEqual(reloaded.readProposalAnnotations("workspace:中文"), saved)
  assert.equal(api.readProposalAnnotations("workspace:中文").items.length, 2)
})

test("annotation drafts: intentionally cleared and newer instruction-only drafts beat legacy copies", async () => {
  const api = await load()
  for (const [workspace, instruction] of [
    ["cleared", ""],
    ["newer-shared", "A newer shared remark"],
  ]) {
    session.setItem(
      legacyKey(workspace, "chapter.md"),
      JSON.stringify(legacy()),
    )
    const saved = draft({ items: [], instruction, stamp: "intentional-empty" })
    api.writeProposalAnnotations(workspace, saved)
    const reloaded = await load()
    assert.deepEqual(reloaded.readProposalAnnotations(workspace), saved)
  }
})

test("annotation drafts: workspace subscriptions notify local writes once and unsubscribe cleanly", async () => {
  const api = await load()
  let first = 0
  let second = 0
  const stopFirst = api.subscribeProposalAnnotations("first", () => first++)
  const stopSecond = api.subscribeProposalAnnotations("second", () => second++)
  api.writeProposalAnnotations("first", draft())
  assert.equal(first, 1)
  assert.equal(second, 0)
  stopFirst()
  api.writeProposalAnnotations("first", draft({ stamp: "later" }))
  assert.equal(first, 1)
  stopSecond()
})

test("annotation drafts: cross-document notifications replace only their scoped snapshot", async () => {
  const api = await load()
  const first = api.readProposalAnnotations("first")
  const other = api.readProposalAnnotations("other")
  let calls = 0
  const stop = api.subscribeProposalAnnotations("first", () => calls++)
  const saved = draft()
  const raw = JSON.stringify(saved)
  local.setItem(storageKey("first"), raw)
  storageEvent(storageKey("first"), raw)
  const next = api.readProposalAnnotations("first")
  assert.notEqual(next, first)
  assert.deepEqual(next, saved)
  assert.equal(api.readProposalAnnotations("first"), next)
  assert.equal(api.readProposalAnnotations("other"), other)
  assert.equal(calls, 1)
  storageEvent(storageKey("unrelated"), null)
  assert.equal(calls, 1)
  stop()
})

test("annotation drafts: a snapshot read before the queued storage event cannot hide the notification", async () => {
  const api = await load()
  api.readProposalAnnotations("queued-event")
  let calls = 0
  const stop = api.subscribeProposalAnnotations("queued-event", () => calls++)
  const raw = JSON.stringify(draft())
  local.setItem(storageKey("queued-event"), raw)
  const updated = api.readProposalAnnotations("queued-event")
  storageEvent(storageKey("queued-event"), raw)
  assert.equal(calls, 1)
  assert.equal(api.readProposalAnnotations("queued-event"), updated)
  stop()
})

test("annotation migration: a session-cleared legacy remark beats an older persistent backup", async () => {
  const api = await load()
  const key = legacyKey("legacy-clear", "chapter.md")
  local.setItem(key, JSON.stringify(legacy()))
  session.setItem(
    key,
    JSON.stringify(legacy({ text: "", stamp: "newer-empty" })),
  )
  assert.deepEqual(api.readProposalAnnotations("legacy-clear"), {
    items: [],
    instruction: "",
    stamp: "initial",
  })
  assert.equal(JSON.parse(session.getItem(key)!).stamp, "newer-empty")
})

test("annotation drafts: every mounted subscriber observes a foreign workspace update", async () => {
  const api = await load()
  api.readProposalAnnotations("shared")
  let first = 0
  let second = 0
  const stopFirst = api.subscribeProposalAnnotations("shared", () => first++)
  const stopSecond = api.subscribeProposalAnnotations("shared", () => second++)
  const raw = JSON.stringify(draft())
  local.setItem(storageKey("shared"), raw)
  storageEvent(storageKey("shared"), raw)
  assert.equal(first, 1)
  assert.equal(second, 1)
  stopFirst()
  stopSecond()
})

test("annotation drafts: blocked storage keeps the latest live empty or nonempty draft", async () => {
  const api = await load()
  const saved = draft()
  local.failRead = session.failRead = true
  local.failWrite = session.failWrite = true
  api.writeProposalAnnotations("blocked", saved)
  assert.deepEqual(api.readProposalAnnotations("blocked"), saved)
  const cleared = draft({ items: [], instruction: "", stamp: "new-empty" })
  api.writeProposalAnnotations("blocked", cleared)
  assert.deepEqual(api.readProposalAnnotations("blocked"), cleared)
})

test("annotation drafts: either readable durable store can recover without the other", async () => {
  for (const blocked of ["local", "session"]) {
    const api = await load()
    const saved = draft()
    const store = blocked === "local" ? local : session
    store.failRead = store.failWrite = true
    api.writeProposalAnnotations(blocked, saved)
    const reloaded = await load()
    assert.deepEqual(reloaded.readProposalAnnotations(blocked), saved)
    store.failRead = store.failWrite = false
  }
})

test("annotation drafts: a stale readable backup cannot replace newer typing or an intentional empty draft after reload", async () => {
  for (const blocked of ["local", "session"]) {
    const api = await load()
    const workspace = `stale-backup-${blocked}`
    api.writeProposalAnnotations(workspace, draft({ stamp: "older" }))
    const store = blocked === "local" ? local : session
    store.failWrite = true
    const newer = draft({ items: [], instruction: "", stamp: "newer-empty" })
    api.writeProposalAnnotations(workspace, newer)
    assert.deepEqual(api.readProposalAnnotations(workspace), newer)
    store.failWrite = false
    const reloaded = await load()
    assert.deepEqual(reloaded.readProposalAnnotations(workspace), newer)
  }
})

test("annotation migration: preserve several captured chapter scopes without network or rebinding", async () => {
  const api = await load()
  const workspace = "workspace:中文"
  session.setItem(
    legacyKey(workspace, "中文/方法.md"),
    JSON.stringify(legacy()),
  )
  session.setItem(
    legacyKey(workspace, "whole.md"),
    JSON.stringify(legacy({ scope: { revision: "whole-old-revision" } })),
  )
  session.setItem(legacyKey("foreign", "chapter.md"), JSON.stringify(legacy()))
  session.setItem(`${legacyKey(workspace, "whole.md")}:attempt`, "{broken")
  const saved = api.readProposalAnnotations(workspace)
  assert.equal(saved.items.length, 2)
  const selected = saved.items.find((value) => value.path === "中文/方法.md")!
  assert.equal(selected.regionId, "proposal:中文/方法.md")
  assert.equal(selected.baseRevision, "older-captured-revision")
  assert.deepEqual(selected.selection, {
    start: 8,
    end: 12,
    original_text: "😀甲乙",
  })
  assert.equal(selected.instruction, "  Older exact remark\n")
  assert.equal(selected.displayText, "😀甲乙")
  assert.equal(selected.stamp, "legacy-stamp")
  assert.equal(selected.checked, true)
  const whole = saved.items.find((value) => value.path === "whole.md")!
  assert.equal(whole.selection, undefined)
  assert.equal(whole.baseRevision, "whole-old-revision")
  assert.notEqual(selected.id, whole.id)
  assert.equal(saved.instruction, "")
  const reloaded = await load()
  assert.deepEqual(reloaded.readProposalAnnotations(workspace), saved)
})

test("annotation migration: preserve an exact legacy selection with an unconfirmed empty revision", async () => {
  const api = await load()
  const workspace = "legacy-unconfirmed-revision"
  const key = legacyKey(workspace, "中文/方法.md")
  const selected = {
    selection: { start: 8, end: 12, original_text: "😀甲乙" },
    displayText: "😀甲乙",
  }
  const value = legacy({ scope: { revision: "", selected } })
  const raw = JSON.stringify(value)
  session.setItem(key, raw)

  const recovered = api.readProposalAnnotations(workspace)
  assert.equal(recovered.items.length, 1)
  const item = recovered.items[0]
  assert.deepEqual(item, {
    id: item.id,
    regionId: "proposal:中文/方法.md",
    path: "中文/方法.md",
    baseRevision: "legacy-unconfirmed",
    selection: selected.selection,
    displayText: selected.displayText,
    instruction: value.text,
    checked: true,
    stamp: value.stamp,
  })
  assert.match(item.id, /^[\da-f]{8}-[\da-f-]{27}$/i)
  assert.equal(session.getItem(key), raw)
  const reloaded = await load()
  assert.deepEqual(reloaded.readProposalAnnotations(workspace), recovered)
})

test("annotation migration: failed or unconfirmed destination writes never erase the legacy source", async () => {
  for (const mode of ["throws", "silently-fails"]) {
    const api = await load()
    const key = legacyKey(mode, "chapter.md")
    const raw = JSON.stringify(legacy())
    session.setItem(key, raw)
    if (mode === "throws") local.failWrite = session.failWrite = true
    else local.ignoreWrite = session.ignoreWrite = true
    const saved = api.readProposalAnnotations(mode)
    assert.equal(saved.items.length, 1)
    assert.equal(session.getItem(key), raw)
    assert.equal(api.readProposalAnnotations(mode), saved)
    local.failWrite = session.failWrite = false
    local.ignoreWrite = session.ignoreWrite = false
    api.writeProposalAnnotations(mode, saved)
    const reloaded = await load()
    assert.deepEqual(reloaded.readProposalAnnotations(mode), saved)
  }
})

test("annotation migration: malformed or ambiguous legacy payloads never widen into whole chapters", async () => {
  const api = await load()
  const candidates = [
    legacy({ text: "  \n" }),
    legacy({ scope: { revision: "" } }),
    legacy({ scope: { revision: "old", selected: {} } }),
    legacy({
      scope: {
        revision: "old",
        selected: {
          selection: { start: 2, end: 4, original_text: "mismatched" },
          displayText: "mismatched",
        },
      },
    }),
  ]
  for (const [index, value] of candidates.entries())
    session.setItem(legacyKey("invalid", `${index}.md`), JSON.stringify(value))
  session.setItem("paper-chapter-ai:invalid:%ZZ", JSON.stringify(legacy()))
  assert.deepEqual(api.readProposalAnnotations("invalid"), {
    items: [],
    instruction: "",
    stamp: "initial",
  })
})

test("annotation drafts: corrupted current storage is preserved and does not trigger legacy replacement", async () => {
  const api = await load()
  const key = storageKey("malformed")
  local.setItem(key, "{incomplete")
  session.setItem(
    legacyKey("malformed", "chapter.md"),
    JSON.stringify(legacy()),
  )
  assert.deepEqual(api.readProposalAnnotations("malformed"), {
    items: [],
    instruction: "",
    stamp: "initial",
  })
  assert.equal(local.getItem(key), "{incomplete")
})

test("annotation migration: unreadable current storage is not proof that the migration destination is empty", async () => {
  const api = await load()
  const key = storageKey("unreadable-destination")
  const empty = draft({
    items: [],
    instruction: "",
    stamp: "intentional-empty",
  })
  const raw = JSON.stringify(empty)
  local.setItem(key, raw)
  session.setItem(
    legacyKey("unreadable-destination", "chapter.md"),
    JSON.stringify(legacy()),
  )
  local.failRead = true
  assert.equal(
    api.readProposalAnnotations("unreadable-destination").items.length,
    0,
  )
  assert.equal(local.values.get(key), raw)
  local.failRead = false
  assert.deepEqual(api.readProposalAnnotations("unreadable-destination"), empty)
})

test("annotation drafts: invalid stored items retain their recoverable raw draft rather than becoming a smaller send set", async () => {
  const api = await load()
  for (const [index, bad] of [
    item({ checked: "true" as unknown as boolean }),
    item({ selection: { start: 2, end: 2, original_text: "" } }),
    item({ selection: { start: 2, end: 6, original_text: "wrong" } }),
  ].entries()) {
    const workspace = `invalid-current-${index}`
    const raw = JSON.stringify(draft({ items: [item(), bad] }))
    local.setItem(storageKey(workspace), raw)
    assert.equal(api.readProposalAnnotations(workspace).items.length, 0)
    assert.equal(local.getItem(storageKey(workspace)), raw)
  }
})

test("annotation identity: repeat exact selection focuses the existing item without replacing its remark", async () => {
  const api = await load()
  const original = item()
  const repeated = item({ instruction: "Different remark", stamp: "new" })
  assert.equal(
    api.findDuplicateProposalAnnotation([original], repeated),
    original,
  )
  assert.equal(original.instruction, "  Keep the exact author instruction.\n")
  assert.equal(
    api.findDuplicateProposalAnnotation([original], {
      ...repeated,
      baseRevision: "new-revision",
    }),
    undefined,
  )
  assert.equal(
    api.findDuplicateProposalAnnotation([original], {
      ...repeated,
      selection: { start: 8, end: 12, original_text: "😀甲乙" },
    }),
    undefined,
  )
})

test("annotation conflicts: half-open ranges allow adjacency and reject intersections or whole-chapter mixtures", async () => {
  const api = await load()
  const first = item()
  const adjacent = item({
    selection: { start: 6, end: 8, original_text: "甲乙" },
  })
  const crossing = item({
    selection: { start: 4, end: 8, original_text: "甲乙丙丁" },
  })
  const whole = item({ selection: undefined })
  assert.equal(api.proposalAnnotationTargetsOverlap(first, adjacent), false)
  assert.equal(api.proposalAnnotationTargetsOverlap(first, crossing), true)
  assert.equal(api.proposalAnnotationTargetsOverlap(first, whole), true)
  assert.equal(api.proposalAnnotationTargetsOverlap(whole, first), true)
  assert.equal(
    api.findDuplicateProposalAnnotation(
      [whole],
      item({ selection: undefined }),
    ),
    whole,
  )
  assert.deepEqual(
    api.proposalAnnotationOverlaps([first, adjacent, crossing]),
    [
      [first.id, crossing.id],
      [adjacent.id, crossing.id],
    ],
  )
})

test("annotation conflicts: other chapters and captured revisions are not comparable", async () => {
  const api = await load()
  const first = item()
  for (const other of [
    item({ path: "other.md", regionId: "proposal:other.md" }),
    item({ regionId: "other-region" }),
    item({ baseRevision: "another-captured-revision" }),
  ]) {
    assert.equal(api.proposalAnnotationTargetsOverlap(first, other), false)
    assert.equal(api.findDuplicateProposalAnnotation([first], other), undefined)
  }
})
