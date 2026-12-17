import assert from "node:assert/strict"
import { test } from "node:test"
import { demoHistory } from "../src/components/ResearchDemo/demoHistory.ts"
import { proposalData } from "../src/components/ResearchDemo/proposalData.ts"
import {
  changeReview,
  completed,
  type Exercise,
  initial,
  invalidate,
  jumpTo,
  nextAction,
  proposalSchema,
  revise,
} from "../src/components/ResearchDemo/proposalExercise.ts"
import { proposalStudy } from "../src/components/ResearchDemo/proposalExerciseData.ts"

test("a stage jump previews the draft without granting any author decisions", () => {
  assert.equal(nextAction(initial), "start")
  assert.equal(nextAction({ ...initial, started: true }), "priority-time")
  const distance: Exercise = { ...initial, priority: "distance", chosen: true }
  assert.equal(nextAction({ ...distance, ...jumpTo(0) }), "start")
  assert.equal(
    nextAction({ ...distance, ...jumpTo(0), started: true }),
    "priority-distance",
  )
  assert.equal(nextAction({ ...distance, ...jumpTo(1) }), "evidence-1")
  assert.equal(nextAction({ ...distance, ...jumpTo(2) }), "plan")
  assert.equal(
    nextAction({ ...distance, ...jumpTo(2), chapter: "S6" }),
    "draft",
  )
  const review = { ...distance, ...jumpTo(4) }
  assert.equal(nextAction(review), "review-all")
  assert.equal(review.priority, "distance")
  assert.equal(review.proof, "none")
  assert.deepEqual(review.applied, [])
  assert.equal(
    nextAction({ ...review, reviewed: completed.reviewed }),
    "template-reading",
  )
})

test("successive acceptances preserve the previous methods revision and retire only its check", () => {
  const partial: Exercise = { ...completed, applied: [1] }
  const edited = { ...partial, ...revise(partial, [0]) }
  assert.deepEqual(edited.applied, [1, 0])
  assert.equal(edited.separate, true)
  assert.deepEqual(
    edited.reviewed,
    partial.reviewed.filter((id) => id !== "S7"),
  )
  assert.equal(edited.proof, "stale")
  assert.equal(nextAction(edited), "history")
  assert.deepEqual(revise(edited, [0]), {})
  assert.equal(proposalSchema.safeParse(edited).success, true)
  assert.equal(revise(initial, [0, 1]).separate, false)
})

test("restoring a review mark or a template still requires a fresh proof", () => {
  const undone = { ...completed, ...changeReview(completed, "S2", false) }
  assert.equal(nextAction(undone), "review-all")
  assert.equal(
    nextAction({ ...undone, ...changeReview(undone, "S2", true) }),
    "layout",
  )
  const formal: Exercise = {
    ...completed,
    template: "formal",
    proof: invalidate(completed),
  }
  assert.equal(
    nextAction({ ...formal, template: "reading", proof: invalidate(formal) }),
    "layout",
  )
  assert.equal(nextAction({ ...formal, proof: "ready" }), "inspect")
  assert.equal(nextAction(completed), "download")
})

test("invalid persisted approvals and duplicate notes fail validation", () => {
  for (const patch of [
    { template: null },
    { reviewed: [] },
    { reviewed: Array(9).fill("S7") },
    { applied: [0, 0] },
    { applied: [2] },
    { applied: [1], separate: true },
    { chapter: "S10" },
  ])
    assert.equal(
      proposalSchema.safeParse({ ...completed, ...patch }).success,
      false,
    )
  assert.deepEqual(proposalSchema.parse(completed), completed)
})

test("real guidance and source manifests follow each milestone in both languages and priorities", () => {
  for (const zh of [false, true])
    for (const priority of ["distance", "time"] as const) {
      const workspaceId = "research-demo-fictitious"
      const build = (step: number) =>
        proposalStudy(
          { ...initial, priority, ...jumpTo(step) },
          zh,
          workspaceId,
        )
      assert.equal(build(0).guidance.milestone, "new")
      const start = proposalStudy(
        { ...initial, priority, started: true },
        zh,
        workspaceId,
      )
      assert.equal(start.guidance.milestone, "direction")
      assert.equal(start.guidance.needsAuthor?.options.length, 2)
      const source = build(1)
      assert.equal(source.guidance.milestone, "evidence")
      assert.equal(source.guidance.stage?.evidence.length, 3)
      const path = source.guidance.stage?.chapters.find(
        (c) => c.id === "S4",
      )?.path
      assert.ok(path)
      assert.match(source.versions[0].files[path], /12\.5%[^\n]+10\.0%/)
      assert.match(source.versions[0].files[path], /120\.0 km[^\n]+121\.2 km/)
      const plan = build(2)
      assert.equal(plan.guidance.milestone, "plan")
      assert.equal(
        plan.guidance.primaryChapterPath,
        proposalData(zh, priority, []).chapters[5].path,
      )
      const draft = build(3)
      assert.equal(draft.guidance.milestone, "draft")
      assert.equal(draft.workspace.proposal_chapters?.length, 9)
      assert.equal(draft.guidance.stage?.chapters.length, 9)
      const ready = build(4)
      assert.deepEqual(ready.guidance.completedMilestones, [
        "direction",
        "evidence",
        "plan",
        "draft",
      ])
      assert.equal(ready.guidance.milestone, "review")
      assert.deepEqual(draft.versions, ready.versions)
      for (const section of proposalData(zh, priority, []).chapters) {
        const region = ready.regions.find(
          (r) => r.id === `proposal:${section.path}`,
        )
        assert.equal(region?.kind, "proposal_section")
        assert.equal(region?.content, section.body)
        assert.equal(ready.versions[0].files[section.path], section.body)
      }
    }
})

test("native history compares only the applied methods passages across all batch boundaries", async () => {
  const workspaceId = "research-demo-history"
  const s1 = { ...completed, applied: [1] as (0 | 1)[] }
  const s2 = { ...s1, ...revise(s1, [0]) }
  const { edits, versions, activeSource } = proposalStudy(
    s2,
    false,
    workspaceId,
  )
  assert.equal(versions.length, 3)
  const path = "7-研究方法.md"
  for (const [index, v] of versions.entries()) {
    assert.equal(
      v.source.parent_version_id,
      versions[index - 1]?.source.id ?? null,
    )
    assert.equal(v.files[path].includes(edits[0].quote), index < 2)
    assert.equal(v.files[path].includes(edits[1].quote), index === 0)
  }
  const request = demoHistory(versions)
  const prefix = `/api/v1/llm4ad/papers/workspaces/${workspaceId}/history`
  const comparison = await request(
    `${prefix}/compare?base_id=source:${versions[1].source.id}&target_id=source:${activeSource.id}`,
  )
  const result = await comparison.json()
  assert.equal(result.counts.modified, 1)
  assert.equal(
    result.files.find((file: { status: string }) => file.status === "modified")
      .path,
    `source/${path}`,
  )
  assert.equal(proposalStudy(completed, false, workspaceId).versions.length, 2)
  assert.equal(
    proposalStudy({ ...completed, template: "formal" }, false, workspaceId)
      .activeSource.content_hash,
    proposalStudy(completed, false, workspaceId).activeSource.content_hash,
  )
})
