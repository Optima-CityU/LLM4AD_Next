import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { proposalPdf } from "../src/components/ResearchDemo/proposalData.ts"
import {
  completed,
  type Exercise,
  invalidate,
} from "../src/components/ResearchDemo/proposalExercise.ts"
import { proposalStudy } from "../src/components/ResearchDemo/proposalExerciseData.ts"
import { proposalFinalization } from "../src/components/ResearchDemo/proposalFinalization.ts"
import {
  proposalRenderBuildMatches,
  proposalRenderExportAllowed,
} from "../src/lib/proposalRender.ts"

function manuscript(state: Exercise, zh = false) {
  const { workspace, activeSource, chapters } = proposalStudy(state, zh, "demo")
  const review = {
    chapters,
    reviewStatus: Object.fromEntries(
      chapters.map((c) => [c.path, state.reviewed.includes(c.id)]),
    ),
  }
  return { workspace, activeSource, review }
}

test("all 32 proofs follow the author's saved layout, priority, language and selected passages", async () => {
  const builds = new Set<string>(),
    cards = new Set<string>()
  const edits: Exercise["applied"][] = [[], [0], [1], [0, 1]]
  for (const zh of [false, true]) {
    for (const priority of ["time", "distance"] as const) {
      for (const applied of edits) {
        for (const template of ["reading", "formal"] as const) {
          const state = { ...completed, applied, template, priority }
          const { workspace, activeSource, review } = manuscript(state, zh)
          const { snapshot, templates, revision } = proposalFinalization(
            zh,
            state,
            workspace,
            activeSource,
            review,
          )
          assert.equal(snapshot.chapters.filter((c) => c.reviewed).length, 9)
          const result = snapshot.result
          assert.ok(
            result?.build_id && proposalRenderBuildMatches(result, revision),
          )
          assert.ok(proposalRenderExportAllowed(result))
          assert.equal(
            result.pdf_url,
            proposalPdf(zh, priority, applied, template),
          )
          assert.equal(result.validation?.checked_pages, 2)
          builds.add(result.build_id)
          for (const item of templates.items) {
            assert.ok(item.id === "reading" || item.id === "formal")
            assert.equal(
              item.sample_pdf_url,
              proposalPdf(zh, priority, applied, item.id),
            )
            assert.equal(
              item.sample_image_url,
              proposalPdf(zh, "time", [], item.id).replace(".pdf", ".webp"),
            )
            cards.add(item.sample_image_url)
          }
        }
      }
    }
  }
  assert.equal(builds.size, 32)
  assert.equal(cards.size, 4)
  for (const path of cards) {
    const bytes = await readFile(new URL(`../public${path}`, import.meta.url))
    assert.equal(bytes.toString("ascii", 8, 12), "WEBP")
  }
})

test("saving a template and inspecting a sample never confer proof approval", () => {
  const { workspace, activeSource, review } = manuscript(completed)
  const result = (patch: Partial<Exercise>) =>
    proposalFinalization(
      false,
      { ...completed, ...patch },
      workspace,
      activeSource,
      review,
    ).snapshot.result
  assert.equal(result({ proof: "none" }), null)
  const ready = result({ proof: "ready" })
  assert.equal(ready?.confirmation_required, true)
  assert.equal(proposalRenderExportAllowed(ready), false)
  const switched: Exercise = { ...completed, proof: invalidate(completed) }
  assert.equal(result({ ...switched, template: "formal" }), null)
  assert.equal(
    result({ proof: invalidate(switched), template: "reading" }),
    null,
  )
})

test("stale sources, unreviewed chapters and mismatched entry order fail closed", () => {
  const { workspace, activeSource, review } = manuscript(completed)
  const current = () =>
    proposalFinalization(false, completed, workspace, activeSource, review)
      .snapshot
  assert.equal(current().confirmed, true)
  assert.equal(
    proposalFinalization(true, completed, workspace, activeSource, review)
      .snapshot.result,
    null,
  )
  for (const patch of [
    { priority: "distance" },
    { applied: [0] },
    { reviewed: [] },
  ] satisfies Partial<Exercise>[]) {
    assert.equal(
      proposalFinalization(
        false,
        { ...completed, ...patch },
        workspace,
        activeSource,
        review,
      ).snapshot.result,
      null,
    )
  }
  const path = review.chapters[6].path
  review.reviewStatus[path] = false
  assert.equal(current().result, null)
  review.reviewStatus[path] = true
  review.chapters.reverse()
  assert.equal(current().result, null)
  review.chapters.reverse()
  assert.equal(current().confirmed, true)
  for (const patch of [
    { workspace_id: "foreign" },
    { id: "old" },
    { content_hash: "stale" },
    { manifest: activeSource.manifest.filter((item) => item !== path) },
  ]) {
    assert.equal(
      proposalFinalization(
        false,
        completed,
        workspace,
        { ...activeSource, ...patch },
        review,
      ).snapshot.result,
      null,
    )
  }
})
