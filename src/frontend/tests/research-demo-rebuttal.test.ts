import assert from "node:assert/strict"
import test from "node:test"
import {
  owner,
  pointIds,
  rebuttalData,
  reviewers,
  stances,
} from "../src/components/ResearchDemo/rebuttalData.ts"
import {
  allCurrent,
  checkpoint,
  completed,
  confirmed,
  draft,
  initial,
  response,
  revise,
  schema,
} from "../src/components/ResearchDemo/rebuttalExercise.ts"
import {
  draftReplies,
  graphNode,
  projectExercise,
  regionId,
  selectedNode,
} from "../src/components/ResearchDemo/rebuttalExerciseWorkspace.ts"
import { buildCitationIndex } from "../src/lib/rebuttalCitations.ts"
import { projectRebuttalFlow } from "../src/lib/rebuttalFlow.ts"
import { exactRange } from "../src/lib/rebuttalReader.ts"
import { buildRebuttalTree } from "../src/lib/rebuttalTree.ts"
import { reviewWriting } from "../src/lib/reviewWriting.ts"

test("only unmodified finished replies expose complete read-only editing receipts", () => {
  for (const zh of [false, true]) {
    const data = rebuttalData(zh)
    const history = (state: typeof initial, results = true) =>
      projectExercise(data, state, "exercise", undefined, results).snapshot
        .batches ?? []
    assert.deepEqual(history(completed, false), [])
    assert.deepEqual(history(checkpoint(2)), [])
    const receipts = history(completed)
    assert.equal(receipts.length, 7)
    assert.equal(new Set(receipts.map((batch) => batch.id)).size, 7)
    for (const point of data.points) {
      const batch = receipts.find(
        (batch) => batch.items[0].region_id === regionId(point.id),
      )
      assert.ok(batch)
      assert.equal(batch.state, "applied")
      assert.equal(batch.prompt, "")
      assert.equal(batch.items.length, 2)
      assert.deepEqual(
        batch.applied_annotation_ids,
        batch.items.map((item) => item.id),
      )
      const before = draft(data, initial, point).body
      const after = draft(data, completed, point).body
      for (const [index, item] of batch.items.entries()) {
        const edit = point.edits[index]
        assert.equal(item.original_text, edit.quote)
        assert.equal(item.replacement_text, edit.replacement)
        assert.equal(item.instruction, edit.note)
        assert.ok(item.selection)
        assert.equal(
          before.slice(item.selection.start, item.selection.end),
          edit.quote,
        )
        assert.ok(after.includes(edit.replacement))
      }
    }
    const edited = revise(completed, {
      kind: "write",
      id: "B.2",
      content: "Author edit",
    })
    for (const changed of [
      edited,
      { ...completed, applied: { ...completed.applied, "B.2": [0] as [0] } },
      revise(completed, { kind: "stance", id: "B.2", tone: "high" }),
    ]) {
      assert.deepEqual(
        history(changed),
        receipts.filter(
          (batch) => batch.items[0].region_id !== regionId("B.2"),
        ),
      )
    }
  }
})

test("all points have exact source quotes and two stable, independent edits in each language", () => {
  for (const zh of [false, true]) {
    const data = rebuttalData(zh)
    assert.deepEqual(
      data.points.map((p) => p.id),
      pointIds,
    )
    assert.deepEqual(
      reviewers.map((id) => data.branch(id).length),
      [2, 3, 2],
    )
    for (const p of data.points) {
      assert.equal(data.report(owner(p.id)).split(p.question).length, 2)
      const base = checkpoint(2)
      const bodies = stances.map((tone) => {
        const state = revise(base, { kind: "stance", id: p.id, tone })
        const original = draft(data, state, p).body
        for (const accepted of [[0], [1], [0, 1]]) {
          const edited = revise(state, { kind: "edit", id: p.id, accepted })
          const revised = draft(data, edited, p).body
          for (const [n, edit] of p.edits.entries()) {
            assert.equal(original.split(edit.quote).length, 2)
            assert.equal(
              revised.includes(edit.replacement),
              accepted.includes(n),
            )
            assert.equal(revised.includes(edit.quote), !accepted.includes(n))
          }
        }
        return original
      })
      assert.equal(new Set(bodies).size, 3)
    }
    const table = data.points
      .filter((p) => p.section === data.table)
      .map((p) => p.evidence)
      .join(" ")
    for (const figure of [
      "12.5%",
      "10.0%",
      "2.5",
      "20%",
      "120.0 km",
      "121.2 km",
      "1%",
      "3%",
    ]) {
      assert.ok(table.includes(figure))
      assert.ok(data.chair.includes(figure))
    }
  }
})

test("finished responses include the worked revisions while the guided exercise starts as a draft", () => {
  for (const zh of [false, true]) {
    const data = rebuttalData(zh)
    for (const point of data.points) {
      const answer = draft(data, completed, point)
      const original = draft(data, checkpoint(2), point)
      const letter = response(data, completed, owner(point.id))
      for (const edit of point.edits) {
        assert.ok(answer.body.includes(edit.replacement))
        assert.ok(letter?.includes(edit.replacement))
        assert.ok(original.body.includes(edit.quote))
      }
      assert.equal(
        revise(completed, { kind: "edit", id: point.id, accepted: [0, 1] }),
        completed,
      )
    }
  }
})

test("every author gate holds at every combination of checked points", () => {
  const data = rebuttalData(false)
  for (let mask = 0; mask < 2 ** pointIds.length; mask++) {
    let state = checkpoint(2)
    for (const [bit, id] of pointIds.entries()) {
      if (mask & (1 << bit)) state = revise(state, { kind: "check", id })
    }
    assert.equal(revise(state, { kind: "chair" }), state)
    for (const id of reviewers) {
      const ready = data.branch(id).every((p) => state.checked.includes(p.id))
      assert.equal(confirmed(state, id), ready)
      state = revise(state, { kind: "assemble", id })
      assert.equal(Boolean(response(data, state, id)), ready)
      assert.equal(state.assembled.includes(id), ready)
    }
    assert.equal(allCurrent(state), state.checked.length === 7)
    assert.equal(state.chair, false)
    assert.equal(
      revise(state, { kind: "chair" }).chair,
      state.checked.length === 7,
    )
    assert.deepEqual(schema.parse(state), state)
  }
})

test("a revision or withdrawal invalidates only that point, its reviewer and the chair", () => {
  const data = rebuttalData(true)
  const approvedDraft = revise(checkpoint(4), { kind: "chair" })
  assert.equal(approvedDraft.chair, true)
  assert.equal(allCurrent(approvedDraft), true)
  for (const id of pointIds) {
    for (const action of [
      { kind: "edit", id, accepted: [1] },
      { kind: "stance", id, tone: "high" },
      { kind: "check", id },
    ] as const) {
      const changed = revise(approvedDraft, { ...action })
      assert.deepEqual(
        changed.checked,
        pointIds.filter((key) => key !== id),
      )
      assert.deepEqual(
        changed.assembled,
        reviewers.filter((key) => key !== owner(id)),
      )
      assert.equal(changed.chair, false)
      assert.equal(response(data, changed, owner(id)), null)
      const checked = revise(changed, { kind: "check", id })
      assert.equal(revise(checked, { kind: "chair" }), checked)
      const current = revise(checked, { kind: "assemble", id: owner(id) })
      assert.equal(current.chair, false)
      const point = data.points.find((p) => p.id === id)!
      assert.ok(
        response(data, current, owner(id))?.includes(
          draft(data, changed, point).body,
        ),
      )
      assert.equal(revise(current, { kind: "chair" }).chair, true)
    }
  }
})

test("shortcuts require opt-in and never silently create an AC letter", () => {
  for (const state of [initial, checkpoint(1), checkpoint(2)]) {
    assert.equal(revise(state, { kind: "remaining" }), state)
    assert.equal(revise(state, { kind: "chair" }), state)
  }
  const current = revise(checkpoint(3), { kind: "remaining" })
  assert.equal(current.chair, false)
  assert.equal(allCurrent(current), true)
  for (const state of [
    initial,
    completed,
    ...[0, 1, 2, 3, 4].map(checkpoint),
  ]) {
    assert.deepEqual(schema.parse(state), state)
  }
  for (const invalid of [
    { ...completed, checked: ["B.2"] },
    { ...completed, assembled: ["A", "C"] },
    { ...completed, assembled: ["A", "B", "C", "A"] },
    { ...initial, phase: "ready", applied: { "C.1": [0] } },
    { ...completed, tone: { "X.1": "high" } },
    { ...completed, applied: { "A.1": [2] } },
  ])
    assert.equal(schema.safeParse(invalid).success, false)
})

function nativeView(zh: boolean, state: typeof initial, count?: number) {
  const data = rebuttalData(zh)
  const { workspace, snapshot, source, text, originals } = projectExercise(
    data,
    state,
    "exercise",
    count,
  )
  const tree = buildRebuttalTree(workspace, snapshot.regions)
  const model = projectRebuttalFlow(
    tree,
    snapshot.checked_region_ids ?? [],
    (key) => key,
  )
  const writing = reviewWriting(tree, model, snapshot, (key) => key)
  const citations = buildCitationIndex(tree, model, snapshot, "AC")
  return {
    workspace,
    snapshot,
    source,
    text,
    originals,
    model,
    writing,
    citations,
  }
}

test("native projection follows intake, incremental analysis and exact bilingual evidence", () => {
  for (const zh of [true, false]) {
    const data = rebuttalData(zh)
    assert.deepEqual(
      nativeView(zh, initial).model.branches.map((b) => b.id),
      ["report:A", "report:C"],
    )
    const ready = {
      ...checkpoint(1),
      review: {
        title: "B",
        content: `📝\n${data.report("B")}\nAn extra sentence.`,
      },
    }
    const state = draftReplies(ready)
    assert.equal(nativeView(zh, ready).writing.action, "analyze")
    for (let count = 0; count <= 7; count++) {
      const { model, citations } = nativeView(zh, state, count)
      assert.equal(model.items.length, count)
      assert.equal(citations.all.length, 2 * count)
      assert.equal(model.unlinked, 0)
      assert.equal(model.done, 0)
    }
    const { model, citations, text, writing, originals } = nativeView(zh, state)
    assert.equal(writing.action, "check")
    assert.deepEqual(
      model.branches.map((b) => b.children.length),
      [2, 3, 2],
    )
    assert.equal(model.map.get("entry:B-2")?.code, "R2.2")
    for (const id of pointIds) {
      const node = graphNode(id)
      assert.equal(selectedNode(node), id)
      assert.equal(citations.byRegion.get(regionId(id)), node)
      const items = citations.byNode.get(node)!
      assert.deepEqual(
        items.map((c) => c.source),
        ["paper", "review"],
      )
      for (const citation of items) {
        const original =
          citation.source === "paper" ? text : originals.get(owner(id))!.content
        assert.equal(citation.status, "located")
        assert.equal(citation.before + citation.after, "")
        assert.ok(exactRange(original, citation))
        assert.ok(model.map.get(node)?.reply?.response.includes(citation.claim))
      }
    }
    assert.equal(
      citations.byNode.get("entry:B-2")?.[1].reviewText,
      ready.review.content,
    )
    const tones = (["careful", "balanced", "assertive"] as const).map(
      (stance) => nativeView(zh, draftReplies({ ...ready, stance })),
    )
    assert.equal(
      new Set(tones.map((v) => v.model.map.get("entry:B-2")?.reply?.response))
        .size,
      3,
    )
    for (const tone of tones)
      assert.deepEqual(
        tone.citations.all.map((c) => c.quote),
        citations.all.map((c) => c.quote),
      )
  }
})

test("native author actions require checked branches and a separate chair request", () => {
  let state = checkpoint(2)
  for (const id of ["B.2", "B.1", "B.3"] as const)
    state = revise(state, { kind: "check", id })
  const first = nativeView(false, state)
  assert.equal(first.writing.action, "assemble")
  assert.equal(first.writing.assembly?.id, "summary:B")
  state = revise(state, { kind: "assemble", id: "B" })
  const branch = nativeView(false, state)
  assert.equal(branch.writing.completed, 1)
  assert.equal(branch.writing.action, "check")
  state = revise(state, { kind: "remaining" })
  const assembled = nativeView(false, state)
  assert.equal(assembled.writing.completed, 3)
  assert.equal(assembled.writing.action, "chair")
  assert.equal(assembled.writing.chair, undefined)
  for (const doc of Object.values(assembled.snapshot.reviewer_responses ?? {}))
    assert.ok(assembled.workspace.rebuttal_output?.text.includes(doc.text))
  assert.equal(assembled.workspace.rebuttal_output?.ready_for_submission, false)
  state = revise(state, { kind: "chair" })
  const done = nativeView(false, state)
  assert.equal(done.writing.action, "open-chair")
  assert.equal(done.snapshot.ac_current, true)
  const changed = revise(state, {
    kind: "write",
    id: "B.2",
    content: "Manual change",
  })
  const edited = nativeView(false, changed)
  assert.equal(edited.writing.action, "check")
  assert.equal(edited.model.done, 6)
  assert.equal(edited.writing.chair, undefined)
  assert.ok(!edited.workspace.rebuttal_output)
  assert.deepEqual(Object.keys(edited.snapshot.reviewer_responses ?? {}), [
    "A",
    "C",
  ])
  const region = (state: typeof first) =>
    state.snapshot.regions.find((r) => r.id === regionId("B.2"))!
  assert.notEqual(region(edited).revision, region(done).revision)
  assert.equal(region(edited).content, "Manual change")
  assert.ok(
    edited.citations.byNode.get("entry:B-2")?.every((ref) => ref.claim === ""),
  )
})

test("restoring an earlier manual reply removes accepted edits and invalidates only its approvals", () => {
  for (const zh of [false, true]) {
    const data = rebuttalData(zh)
    const id = "B.2"
    const point = data.points.find((point) => point.id === id)
    assert.ok(point)
    const base = checkpoint(2)
    const content = `${draft(data, base, point).body}\n\n${data.title}`
    const write = { kind: "write", id, content } as const
    const saved = revise(base, write)
    assert.equal(revise(saved, write), saved)
    for (const accepted of [[0], [1], [0, 1]]) {
      const applied = revise(saved, { kind: "edit", id, accepted })
      const checked = revise(applied, { kind: "check", id })
      const assembled = revise(checked, { kind: "remaining" })
      const approved = revise(assembled, { kind: "chair" })
      assert.equal(approved.chair, true)
      assert.notEqual(draft(data, approved, point).body, content)

      const restored = revise(approved, write)
      assert.equal(draft(data, restored, point).body, content)
      assert.deepEqual(restored.applied[id], [])
      assert.deepEqual(
        restored.checked,
        pointIds.filter((key) => key !== id),
      )
      assert.deepEqual(restored.assembled, ["A", "C"])
      assert.equal(restored.chair, false)
      assert.equal(revise(restored, write), restored)
      assert.deepEqual(schema.parse(restored), restored)
    }
  }
})

test("changing the stance affects only the next requested document and preserves checked text", () => {
  for (const zh of [false, true]) {
    const data = rebuttalData(zh)
    let state = checkpoint(2)
    for (const id of ["B.1", "B.2", "B.3"] as const)
      state = revise(state, { kind: "check", id })
    state = revise(
      { ...state, stance: "careful" },
      { kind: "assemble", id: "B" },
    )
    const first = nativeView(zh, state).snapshot.reviewer_responses?.B
    assert.ok(first?.opening.includes(data.position.careful))
    state = revise({ ...state, stance: "assertive" }, { kind: "remaining" })
    const second = nativeView(zh, state)
    assert.deepEqual(second.snapshot.reviewer_responses?.B, first)
    assert.ok(
      second.snapshot.reviewer_responses?.A.opening.includes(
        data.position.assertive,
      ),
    )
    for (const point of data.points)
      assert.ok(
        second.workspace.rebuttal_output?.text.includes(
          draft(data, checkpoint(2), point).body,
        ),
      )
    state = revise(state, { kind: "chair" })
    const done = nativeView(zh, { ...state, stance: "balanced" })
    assert.ok(done.workspace.chair_message?.includes(data.position.assertive))
    assert.deepEqual(
      done.snapshot.reviewer_responses,
      second.snapshot.reviewer_responses,
    )
    assert.deepEqual(schema.parse(state), state)
  }
})
