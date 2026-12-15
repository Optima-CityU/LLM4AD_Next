import assert from "node:assert/strict"
import { after, beforeEach, test } from "node:test"

import type {
  PaperAnnotationBatch,
  PaperAnnotationItemCreate,
  PaperRegion,
} from "../src/client/types.gen.ts"
import { proposalData } from "../src/components/ResearchDemo/proposalData.ts"
import {
  rebuttalData,
  stances,
} from "../src/components/ResearchDemo/rebuttalData.ts"
import { createDemoAnnotationStore } from "../src/components/ResearchDemo/useDemoAnnotations.ts"

const workspaceId = "research-demo-local"
const scope = "llm4ad:research-demo:test:notes:methods"
const path = "7-研究方法.md"
const region: PaperRegion = {
  kind: "proposal_section",
  id: `proposal:${path}`,
  title: path,
  revision: "v1",
  content: "🚲 Late.\r\n\r\nFirst late stop.\r\nSecond late stop.",
}
const edits = [
  { quote: "First late stop.", replacement: "First delayed stop." },
  { quote: "Second late stop.", replacement: "Second missed stop." },
]

const storage = new Map<string, string>()
const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")
beforeEach(() => {
  storage.clear()
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  })
})
after(() => {
  if (original) Object.defineProperty(globalThis, "sessionStorage", original)
  else Reflect.deleteProperty(globalThis, "sessionStorage")
})

function note(
  target = region,
  text = edits[0].quote,
  id = "one",
  start = target.content.indexOf(text),
): PaperAnnotationItemCreate {
  return {
    id,
    region_id: target.id,
    base_revision: target.revision,
    instruction: "Quantify this claim.",
    selection: { original_text: text, start, end: start + text.length },
  }
}
function fixture(target = region, script = edits, zh = false) {
  const proposals: PaperAnnotationBatch[] = []
  const approvals: [string, number[]][] = []
  const options = {
    scope,
    workspaceId,
    regions: [target],
    edits: { [target.id]: script },
    zh,
    onPropose: async (batch: PaperAnnotationBatch) => {
      proposals.push(batch)
      return true
    },
    onApply: (id: string, items: number[]) => approvals.push([id, items]),
  }
  const open = () => createDemoAnnotationStore(options.scope, () => options)
  const adapter = open()
  const submit = (
    items: PaperAnnotationItemCreate[],
    key = "request",
    parent?: string,
  ) =>
    adapter.regions.createAnnotationBatch({
      workspaceId,
      requestBody: { items, idempotency_key: key, parent_batch_id: parent },
    })
  const apply = (batchId: string, ids: string[]) =>
    adapter.regions.applyAnnotationBatch({
      workspaceId,
      batchId,
      requestBody: { annotation_ids: ids },
    })
  const reject = (batchId: string) =>
    adapter.regions.rejectAnnotationBatch({ workspaceId, batchId })
  return { submit, apply, reject, adapter, open, options, proposals, approvals }
}

test("every bilingual methods and reply script resolves to its original two edits, including after a partial approval", async () => {
  for (const zh of [false, true]) {
    const data = rebuttalData(zh)
    const cases: { target: PaperRegion; script: typeof edits }[] =
      stances.flatMap((stance) =>
        data.points.map((point) => ({
          target: {
            ...region,
            kind: "rebuttal_entry",
            id: `rebuttal:${point.id.replace(".", "-")}:response`,
            content: [
              data.opening(point.id, stance),
              ...point.edits.map((e) => e.quote),
            ].join("\n\n"),
          },
          script: point.edits,
        })),
      )
    for (const priority of ["time", "distance"] as const) {
      const proposal = proposalData(zh, priority, [])
      cases.push({
        target: { ...region, content: proposal.chapters[6].body },
        script: proposal.edits,
      })
    }
    for (const { target, script } of cases) {
      storage.clear()
      const { submit, apply, options, approvals } = fixture(target, script, zh)
      const candidate = await submit(
        script.map(({ quote }, i) => note(target, quote, String(i))),
      )
      assert.equal(candidate.state, "candidate")
      assert.deepEqual(
        candidate.items.map((item) => item.replacement_text),
        script.map((e) => e.replacement),
      )
      assert.deepEqual(approvals, [])
      await apply(candidate.id, ["0"])
      assert.deepEqual(approvals, [[target.id, [0]]])
      const updated = {
        ...target,
        content: target.content.replace(script[0].quote, script[0].replacement),
        revision: "v2",
      }
      options.regions = [updated]
      const next = await submit([note(updated, script[1].quote)], "second")
      await apply(next.id, ["one"])
      assert.deepEqual(approvals[1], [target.id, [1]])
    }
  }
})

test("UTF-16 offsets distinguish repeated words and approval indices follow script order, independent of note order", async () => {
  const { submit, apply, approvals } = fixture()
  const before = note(region, "late", "first")
  const after = note(
    region,
    "late",
    "second",
    region.content.lastIndexOf("late"),
  )
  const batch = await submit([after, before])
  assert.deepEqual(
    batch.items.map((item) => item.replacement_text),
    ["missed", "delayed"],
  )
  assert.equal(
    batch.items[0].selection?.start,
    region.content.lastIndexOf("late"),
  )
  const receipt = await apply(batch.id, ["second"])
  assert.deepEqual(receipt.applied_annotation_ids, ["second"])
  assert.equal(receipt.items.length, 2)
  assert.deepEqual(approvals, [[region.id, [1]]])
})

test("retry and reload preserve an immutable candidate and never replay a proposal or approval", async () => {
  const { submit, open, apply, proposals, approvals } = fixture()
  const batch = await submit([note()])
  batch.items[0].replacement_text = "changed by consumer"
  assert.equal(
    (await submit([note()])).items[0].replacement_text,
    edits[0].replacement,
  )
  assert.deepEqual(open().batches(), proposals)
  await assert.rejects(submit([{ ...note(), instruction: "Other" }]), {
    status: 409,
  })
  const results = await Promise.all([
    apply(batch.id, ["one"]),
    apply(batch.id, ["one"]),
  ])
  assert.deepEqual(results[0], results[1])
  assert.equal(open().batches()[0].state, "applied")
  assert.equal(proposals.length, 1)
  assert.deepEqual(approvals, [[region.id, [0]]])
})

test("refuse partial quotes that would change unselected characters, whole regions, ambiguous or duplicate passages", async () => {
  const { submit, proposals, adapter, options } = fixture(region, edits, true)
  for (const items of [
    [note(region, "First")],
    [{ ...note(), selection: null }],
    [note(), note()],
    [note(), note(region, edits[0].quote, "different")],
    [note(), { ...note(), id: "two", region_id: "unknown" }],
  ]) {
    await assert.rejects(submit(items), {
      name: "DemoAnnotationError",
      status: 422,
      message: /示例/,
    })
  }
  options.regions = [{ ...region, content: region.content + edits[0].quote }]
  await assert.rejects(submit([note()]), { status: 422 })
  assert.deepEqual(proposals, [])
  assert.deepEqual(adapter.batches(), [])
})

test("boundaries must match the captured revision, including CRLF and surrogate pairs", async () => {
  const { submit } = fixture()
  for (const item of [
    note(region, "🚲", "one", 1),
    note(region, "\udeb2"),
    note(region, "late", "one", 3.5),
    { ...note(), base_revision: "old" },
    note(
      region,
      "First late stop.",
      "one",
      region.content.indexOf("First") - 2,
    ),
  ]) {
    await assert.rejects(submit([item]), { status: 409 })
  }
})

test("unknown, duplicate or empty approval lists cannot close a batch or affect its siblings", async () => {
  const { submit, apply, adapter, approvals } = fixture()
  const { id } = await submit([note()])
  for (const ids of [
    [],
    ["one", "one"],
    ["one", "missing"],
    undefined as unknown as string[],
  ]) {
    await assert.rejects(apply(id, ids), { status: 422 })
  }
  assert.equal(adapter.batches()[0].state, "candidate")
  assert.deepEqual(approvals, [])
})

test("source, revision, unique ownership and frozen replacement must still match when applying", async () => {
  const { submit, apply, options, adapter, approvals } = fixture()
  const { id } = await submit([note()])
  for (const current of [
    [],
    [region, region],
    [{ ...region, revision: "v2" }],
    [{ ...region, content: `${region.content}!` }],
  ]) {
    options.regions = current
    assert.equal(adapter.batches()[0].state, "stale")
    await assert.rejects(apply(id, ["one"]), { status: 409 })
  }
  options.regions = [region]
  options.edits[region.id] = [{ ...edits[0], replacement: "A different patch" }]
  await assert.rejects(apply(id, ["one"]), { status: 409 })
  assert.deepEqual(approvals, [])
})

test("a follow-up supersedes its parent and explicit rejection is final", async () => {
  const { submit, apply, adapter, reject, approvals } = fixture()
  const parent = await submit([note()])
  const next = await submit([note()], "second", parent.id)
  assert.deepEqual(
    adapter.batches().map((b) => b.state),
    ["stale", "candidate"],
  )
  await assert.rejects(apply(parent.id, ["one"]), { status: 409 })
  assert.equal((await reject(next.id)).state, "rejected")
  await assert.rejects(apply(next.id, ["one"]), { status: 409 })
  assert.deepEqual(approvals, [])
})

test("a cancelled follow-up preserves the original candidate and can be retried", async () => {
  const { submit, options, open } = fixture()
  const parent = await submit([note()])
  let settle!: (completed: boolean) => void
  options.onPropose = () =>
    new Promise<boolean>((resolve) => {
      settle = resolve
    })
  const next = () => submit([note()], "follow-up", parent.id)
  const cancelled = next()
  assert.deepEqual(open().batches(), [parent])
  settle(false)
  await assert.rejects(cancelled, { status: 409 })
  assert.deepEqual(open().batches(), [parent])
  const retry = next()
  settle(true)
  const result = await retry
  assert.deepEqual(open().batches(), [{ ...parent, state: "stale" }, result])
})

test("a playback cannot publish after the original revision has changed", async () => {
  const { submit, options, open } = fixture()
  options.onPropose = async () => true
  const pending = submit([note()])
  options.regions = [{ ...region, revision: "v2" }]
  await assert.rejects(pending, { status: 409 })
  assert.deepEqual(open().batches(), [])
})

test("two concurrent retries share a single playback and candidate", async () => {
  const { submit, proposals, open } = fixture()
  const [first, retry] = await Promise.all([submit([note()]), submit([note()])])
  assert.deepEqual(retry, first)
  assert.equal(proposals.length, 1)
  assert.deepEqual(open().batches(), [first])
})

test("a different session, changed exercise, storage reset, and invalid dispatchable cache expose no candidates", async () => {
  const { submit, open, adapter, options, apply } = fixture()
  const { id } = await submit([note()])
  options.workspaceId = "research-demo-another"
  assert.deepEqual(open().batches(), [])
  await assert.rejects(apply(id, ["one"]), { status: 409 })
  options.workspaceId = workspaceId
  options.scope = `${scope}:result`
  assert.deepEqual(open().batches(), [])
  assert.deepEqual(adapter.batches(), [])
  await assert.rejects(apply(id, ["one"]), { status: 409 })
  options.scope = scope
  const [[key, stored]] = storage
  assert.ok(key.startsWith(scope))
  storage.set(key, stored.replace('"candidate"', '"queued"'))
  assert.deepEqual(open().batches(), [])
  storage.clear()
  assert.deepEqual(adapter.batches(), [])
  await assert.rejects(apply(id, ["one"]), { status: 409 })
})

test("a storage-restricted tab can approve in memory", async () => {
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("unavailable")
    },
  })
  const { submit, adapter, apply, approvals } = fixture()
  const { id } = await submit([note()])
  assert.equal(adapter.batches()[0].state, "candidate")
  await apply(id, ["one"])
  assert.deepEqual(approvals, [[region.id, [0]]])
})

test("competing candidates for a changed region expire immediately without invalidating other replies", async () => {
  const { submit, apply, adapter, options, approvals } = fixture()
  const other = {
    ...region,
    id: "rebuttal:B-2:response",
    kind: "rebuttal_entry",
  }
  options.regions.push(other)
  options.edits[other.id] = edits
  const first = await submit([note()])
  const second = await submit([note(region, edits[1].quote)], "later")
  const sibling = await submit([note(other)], "sibling")
  await apply(first.id, ["one"])
  await assert.rejects(apply(second.id, ["one"]), { status: 409 })
  assert.deepEqual(
    adapter.batches().map((batch) => batch.state),
    ["applied", "stale", "candidate"],
  )
  await apply(sibling.id, ["one"])
  assert.deepEqual(approvals, [
    [region.id, [0]],
    [other.id, [0]],
  ])
})
