import assert from "node:assert/strict"
import { test } from "node:test"
import type {
  PaperAnnotationBatch,
  PaperRegion,
} from "../src/client/types.gen.ts"
import type { AnnotationDraft } from "../src/lib/proposalAnnotations.ts"
import {
  appliedRemainder,
  buildRebuttalRequest,
  clearSubmittedNotes,
  isRebuttalResponse,
  matchingResponse,
  newRebuttalNote,
  paragraphRanges,
  rebuttalResponses,
  selectionFromTextarea,
  selectionToTextarea,
} from "../src/lib/rebuttalAnnotations.ts"

const response: PaperRegion = {
  id: "rebuttal:entry:response",
  kind: "rebuttal_entry",
  revision: "v1",
  title: "Evidence",
  content: "😀 前言\r\n\r\n第一段\r\n  \r\n第一段\r\n第二行\n\n结尾",
}

const shared: PaperRegion = {
  ...response,
  id: "rebuttal:global:response",
  kind: "rebuttal_global",
  content: "Shared",
}
const note = newRebuttalNote(
  response,
  "review",
  paragraphRanges(response.content)[2],
)
const other = newRebuttalNote(
  response,
  "second",
  paragraphRanges(response.content)[3],
)
const draft: AnnotationDraft = {
  items: [note, other],
  instruction: "tone",
  stamp: crypto.randomUUID(),
}

test("response allowlist checks both the region kind and its exact field", () => {
  assert.equal(isRebuttalResponse(response), true)
  assert.equal(isRebuttalResponse(shared), false)
  for (const id of [
    "rebuttal:entry:title",
    "rebuttal::response",
    "rebuttal:x:extra:response",
    "rebuttal:rendered:response",
    "rebuttal:legacy-1:response",
    "rebuttal:  :response",
    "rebuttal:rendered",
    "review:r",
    "rebuttal:global:response",
  ])
    assert.equal(isRebuttalResponse({ ...response, id }), false)
  for (const kind of [
    "rebuttal_global",
    "proposal_section",
    "review_original",
    "chair_message",
  ])
    assert.equal(isRebuttalResponse({ ...response, kind }), false)
})

test("ambiguous, synthetic and shadowed targets never appear in the picker", () => {
  const legacy = { ...response, id: "rebuttal:legacy-0:response" }
  assert.deepEqual(
    rebuttalResponses(
      [response, shared, legacy],
      [{ id: "" }, { id: "entry" }, { id: "entry" }],
    ),
    [],
  )
  assert.deepEqual(
    rebuttalResponses(
      [response, shared, legacy],
      [{ id: "legacy-0" }, { id: "global" }],
    ),
    [response],
  )
  assert.deepEqual(
    rebuttalResponses([
      { ...response, content: "  " },
      { ...shared, revision: "" },
    ]),
    [],
  )
})

test("paragraphs retain raw line endings, repeated text and UTF-16 positions", () => {
  const ranges = paragraphRanges(response.content)
  assert.deepEqual(
    ranges.map((range) => range.original_text),
    ["😀 前言", "第一段", "第一段\r\n第二行", "结尾"],
  )
  assert.equal(ranges[2].start, response.content.lastIndexOf("第一段"))
  for (const range of ranges) {
    const [start, end] = selectionToTextarea(response.content, range)
    assert.deepEqual(selectionFromTextarea(response.content, start, end), range)
  }
  assert.deepEqual(paragraphRanges(" \r\n\t\n"), [])
})

test("exact selection cannot split a surrogate or become a whole response by accident", () => {
  const raw = "A😀\r\nB\rC"
  assert.deepEqual(selectionFromTextarea(raw, 1, 6), {
    start: 1,
    end: 7,
    original_text: "😀\r\nB\r",
  })
  for (const pair of [
    [2, 3],
    [0, 2],
    [1, 1],
    [2, 0],
    [-1, 2],
    [0, 99],
    [3, 4],
  ]) {
    assert.equal(selectionFromTextarea(raw, pair[0], pair[1]), undefined)
  }
})

test("one frozen request excludes unchecked items, rejects overlap and guards revisions", () => {
  const regions = [response, shared]
  const payload = buildRebuttalRequest(draft, regions)
  assert.deepEqual(payload, {
    items: draft.items.map((item) => ({
      id: item.id,
      region_id: item.regionId,
      base_revision: "v1",
      selection: item.selection ?? null,
      instruction: item.instruction,
    })),
    instruction: draft.instruction,
    parent_batch_id: null,
    idempotency_key: draft.stamp,
  })
  assert.equal(
    buildRebuttalRequest(draft, [{ ...response, revision: "changed" }, shared]),
    null,
  )
  assert.equal(
    buildRebuttalRequest(draft, [{ ...response, content: "moved" }, shared]),
    null,
  )
  assert.equal(
    buildRebuttalRequest(
      { ...draft, items: [note, newRebuttalNote(response, "entire")] },
      regions,
    ),
    null,
  )
  const checked = {
    ...draft,
    items: [{ ...note, checked: false }, other],
    parentBatchId: "parent",
  }
  assert.equal(buildRebuttalRequest(checked, [response])?.items.length, 1)
  assert.equal(
    buildRebuttalRequest(checked, [response])?.parent_batch_id,
    "parent",
  )
  assert.equal(
    buildRebuttalRequest(
      {
        ...draft,
        items: [
          note,
          { ...note, id: crypto.randomUUID(), selection: undefined },
        ],
      },
      regions,
    ),
    null,
  )
  assert.equal(
    matchingResponse(other, [{ ...response, content: "changed" }]),
    undefined,
  )
})

test("late create receipts remove only the exact submitted draft versions", () => {
  const newer = {
    ...note,
    instruction: "new draft",
    stamp: crypto.randomUUID(),
  }
  const untouched = newRebuttalNote(shared, "another")
  const current = {
    ...draft,
    items: [newer, untouched, other],
    stamp: crypto.randomUUID(),
    instruction: "new tone",
  }
  const after = clearSubmittedNotes(current, draft)
  assert.deepEqual(after.items, [newer, untouched])
  assert.equal(after.instruction, "new tone")
  assert.deepEqual(clearSubmittedNotes(draft, draft).items, [])
})

test("receipts restore only unapproved notes and preserve newer drafts across rounds", () => {
  const batch: PaperAnnotationBatch = {
    ...buildRebuttalRequest(draft, [response, shared])!,
    id: "batch",
    prompt: "queued prompt",
    created_at: "2026-12-12T09:00:00Z",
    state: "applied",
    instruction: "tone",
    applied_annotation_ids: [other.id],
    items: draft.items.map((item) => ({
      id: item.id,
      region_id: item.regionId,
      base_revision: item.baseRevision,
      selection: item.selection ?? null,
      title: item.path,
      instruction: item.instruction,
      original_text: item.displayText,
    })),
  }
  const empty = clearSubmittedNotes(draft, draft)
  const restored = appliedRemainder(empty, batch)
  assert.deepEqual(
    restored.items.map((item) => item.id),
    [note.id],
  )
  assert.equal(restored.items[0].selection?.original_text, note.displayText)
  assert.equal(appliedRemainder(restored, batch).items.length, 1)
  const current = { ...draft, items: [{ ...note, instruction: "newer" }] }
  const followUp = appliedRemainder(
    current,
    { ...batch, state: "candidate", applied_annotation_ids: [] },
    [other.id],
  )
  assert.equal(followUp.parentBatchId, batch.id)
  assert.equal(
    followUp.items.find((item) => item.id === note.id)?.instruction,
    "newer",
  )
  assert.deepEqual(
    followUp.items.filter((item) => item.checked).map((item) => item.id),
    [other.id],
  )
  const applied = appliedRemainder(followUp, batch)
  assert.deepEqual(
    applied.items.map((item) => item.id),
    [note.id],
  )
  assert.equal(applied.items[0].instruction, "newer")
  assert.equal(applied.parentBatchId, undefined)
})

test("one proposal cannot include sibling responses even when their versions match", () => {
  const sibling = { ...response, id: "rebuttal:sibling:response" }
  assert.equal(
    buildRebuttalRequest(
      { ...draft, items: [note, newRebuttalNote(sibling, "sibling")] },
      [response, sibling],
    ),
    null,
  )
  assert.equal(
    buildRebuttalRequest(
      { ...draft, items: [newRebuttalNote(shared, "global")] },
      [shared],
    ),
    null,
  )
  assert.deepEqual(rebuttalResponses([response, response]), [])
})
