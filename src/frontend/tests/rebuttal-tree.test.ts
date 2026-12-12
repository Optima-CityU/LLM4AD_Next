import assert from "node:assert/strict"
import { test } from "node:test"

import type {
  PaperCitationMatch,
  PaperRegion,
  PaperReviewResponse,
  RebuttalEntry,
} from "../src/client"
import { buildCitationIndex } from "../src/lib/rebuttalCitations.ts"
import { projectRebuttalFlow } from "../src/lib/rebuttalFlow.ts"
import { buildRebuttalTree } from "../src/lib/rebuttalTree.ts"
import { reviewWriting } from "../src/lib/reviewWriting.ts"

const review = (id: string, source = "submission"): PaperReviewResponse => ({
  id,
  source_version_id: source,
  reviewer_label: "Anonymous",
  title: null,
  source_system: "manual",
  object_key: "",
  baseline_dimensions: [],
  content_hash: `hash-${id}`,
  created_time: "",
})
const entry = (
  id: string,
  reviewer: string,
  ...issues: string[]
): RebuttalEntry => ({
  id,
  reviewer_id: reviewer,
  title: "A point",
  response: `Reply ${id}`,
  label: "Q",
  concern_ids: issues,
  evidence_status: "needs_author",
})
const question = (id: string, reviewer: string) => ({
  id,
  reviewer_id: reviewer,
  concern: `Explain ${id}`,
  label: "Q",
})
const region = (id: string, reviewId?: string): PaperRegion => ({
  id,
  kind: "rebuttal_entry",
  content: "Latest saved reply",
  title: "A point",
  revision: "rev-2",
  review_id: reviewId,
})
const record = {
  active_source_version_id: "submission",
  reviews: [review("a"), review("b")],
  rebuttal_context: {
    intake: { reviewer_sources: [{ review_id: "b", reviewer_id: "alias" }] },
    analysis: {
      concerns: [
        question("a1", "a"),
        question("b1", "alias"),
        question("b2", "b"),
      ],
    },
  },
}

test("an empty workspace never fabricates coverage or completed work", () => {
  const tree = buildRebuttalTree({ active_source_version_id: null })
  assert.equal(tree.initialStep, "reports")
  assert.equal(tree.total, 0)
  assert.deepEqual(tree.reports, [])
  assert.equal(tree.ready, false)
})

test("late material for the second identically labelled report stays under its ID", () => {
  const before = buildRebuttalTree(record)
  const second = entry("p2", "alias", "b1")
  const after = buildRebuttalTree({
    ...record,
    rebuttal_entries: [second, { ...second }],
  })
  assert.equal(before.reports[1].pending.length, 2)
  assert.deepEqual(after.reports[0], before.reports[0])
  assert.deepEqual(
    after.reports[1].replies.map((point) => point.id),
    ["p2"],
  )
  assert.equal(after.reports[1].pending[0].id, "b2")
  assert.deepEqual([after.covered, after.total], [1, 3])
})

test("coverage counts distinct questions while retaining every independent response", () => {
  const tree = buildRebuttalTree({
    ...record,
    rebuttal_entries: [
      entry("p2", "b", "b1", "b1", "b2"),
      entry("p3", "alias", "b2"),
    ],
  })
  assert.equal(tree.covered, 2)
  assert.equal(tree.reports[1].replies.length, 2)
  assert.equal(tree.reports[1].replies[0].questions.length, 2)
  assert.deepEqual(tree.reports[1].pending, [])
})

test("shared answers have a single body and backlinks on both reports", () => {
  const tree = buildRebuttalTree({
    ...record,
    rebuttal_output: {
      text: "Submission",
      output_format: "text",
      ready_for_submission: true,
      global_response: {
        title: "Shared",
        response: "Once",
        concern_ids: ["a1", "b1", "b2", "b1", "x"],
        evidence_status: "verified",
      },
    },
  })
  assert.equal(tree.shared?.response, "Once")
  assert.deepEqual(tree.shared?.unresolved, ["x"])
  assert.deepEqual(
    tree.reports.map((report) => report.shared.length),
    [1, 2],
  )
  assert.ok(
    tree.reports.every(
      (report) => !report.replies.length && !report.pending.length,
    ),
  )
  assert.equal(tree.covered, 3)
})

test("ambiguous aliases, missing IDs, labels and old source versions never preselect a writer", () => {
  const tree = buildRebuttalTree(
    {
      ...record,
      reviews: [...record.reviews, review("old", "prior")],
      rebuttal_context: {
        ...record.rebuttal_context,
        intake: {
          reviewer_sources: ["a", "b", "old"].map((id) => ({
            review_id: id,
            reviewer_id: "alias",
          })),
        },
      },
      rebuttal_entries: [
        entry("p", "alias", "b1"),
        entry("q", "Anonymous", "a1"),
        entry("r", "old"),
        entry("", "a", "a1"),
      ],
    },
    [region("rebuttal:p:response", "b")],
  )
  assert.deepEqual(
    tree.reports.map((report) => report.id),
    ["a", "b"],
  )
  assert.equal(tree.unlinked.length, 4)
  assert.equal(tree.unlinkedQuestions[0].id, "b1")
  assert.ok(tree.unlinked.every((point) => !point.region))
  assert.equal(tree.covered, 0)
})

test("reused entry or concern IDs with conflicting content cannot silently retarget a save", () => {
  const tree = buildRebuttalTree(
    {
      ...record,
      rebuttal_context: {
        analysis: { concerns: [question("same", "a"), question("same", "b")] },
      },
      rebuttal_entries: [entry("id", "a", "same"), entry("id", "b", "same")],
    },
    [region("rebuttal:id:response")],
  )
  assert.equal(tree.unlinked.length, 2)
  assert.equal(tree.unlinkedQuestions.length, 2)
  assert.equal(tree.total, 0)
  assert.notEqual(tree.unlinked[0].key, tree.unlinked[1].key)
  assert.ok(tree.unlinked.every((point) => !point.region))
})

test("an explicit reviewer cannot take credit for another reviewer's issue", () => {
  const tree = buildRebuttalTree({
    ...record,
    rebuttal_entries: [entry("new", "a", "a1", "b2")],
  })
  assert.deepEqual(tree.reports[0].replies[0].unresolved, ["b2"])
  assert.equal(tree.reports[1].pending.length, 2)
  assert.equal(tree.covered, 1)
})

test("revision matching uses report hashes and exact owned response regions", () => {
  const tree = buildRebuttalTree(
    {
      ...record,
      rebuttal_context: {
        ...record.rebuttal_context,
        reply_review_versions: { p: "old", q: "hash-b" },
      },
      rebuttal_entries: [entry("p", "a", "a1"), entry("q", "b", "b1")],
    },
    [region("rebuttal:p:response", "b"), region("rebuttal:q:response", "b")],
  )
  const [first, second] = tree.reports
  assert.equal(first.replies[0].stale, true)
  assert.equal(first.replies[0].region, undefined)
  assert.equal(first.replies[0].response, "Reply p")
  assert.equal(second.replies[0].stale, false)
  assert.equal(second.replies[0].region?.revision, "rev-2")
  assert.equal(second.replies[0].response, "Latest saved reply")
})

test("published intake-only reports and their verbatim evidence stay readable", () => {
  const tree = buildRebuttalTree({
    active_source_version_id: "submission",
    rebuttal_context: {
      intake: {
        reviewer_sources: [
          {
            review_id: "saved",
            reviewer_id: "r",
            review_markdown: "Original\n",
            source_url: "javascript:void(0)",
          },
        ],
      },
      analysis: { concerns: [question("one", "r")] },
    },
  })
  assert.equal(tree.reports[0].original, "Original\n")
  assert.equal(tree.reports[0].url, "")
  assert.equal(tree.reports[0].region, undefined)
  assert.equal(tree.reports[0].pending.length, 1)
})

test("rendered-only legacy output, author issues, findings and AC note remain separate", () => {
  const tree = buildRebuttalTree({
    active_source_version_id: "submission",
    rebuttal_context: {
      rendered: {
        text: "Old text",
        needs_assembly: true,
        open_placeholders: ["Author"],
        findings: ["Suggestion"],
      },
      intake: { open_questions: ["Question"] },
      chair_message: "Chair only",
    },
  })
  assert.equal(tree.submission, "Old text")
  assert.equal(tree.initialStep, "summary")
  assert.equal(tree.legacy, true)
  assert.deepEqual(tree.authorIssues, ["Question", "Author"])
  assert.deepEqual(tree.findings, ["Suggestion"])
  assert.equal(tree.chairText, "Chair only")
  assert.equal(tree.needsAssembly, true)
  assert.equal(tree.ready, false)
})

test("a pending assembly in the typed output wins over older ready status", () => {
  const output = {
    text: "Previous",
    output_format: "markdown" as const,
    ready_for_submission: true,
    needs_assembly: true,
  }
  const tree = buildRebuttalTree({ ...record, rebuttal_output: output })
  assert.equal(tree.needsAssembly, true)
  assert.equal(tree.ready, false)
  assert.equal(tree.submission, "Previous")
})

test("a missing historical entry ID never borrows the shared response write target", () => {
  const old: Partial<RebuttalEntry> = entry("p", "a", "a1")
  delete old.id
  const tree = buildRebuttalTree(
    { ...record, rebuttal_entries: [old as RebuttalEntry] },
    [{ ...region("rebuttal:global:response"), kind: "rebuttal_global" }],
  )
  assert.equal(tree.unlinked[0].shared, false)
  assert.equal(tree.unlinked[0].response, "Reply p")
  assert.equal(tree.unlinked[0].region, undefined)
  assert.equal(tree.covered, 0)
})

test("a reused alias with a missing target stays unresolved regardless of intake order", () => {
  const sources = [{ reviewer_id: "r" }, { reviewer_id: "r", review_id: "a" }]
  for (const reviewer_sources of [sources, [...sources].reverse()]) {
    const tree = buildRebuttalTree(
      {
        ...record,
        rebuttal_context: { intake: { reviewer_sources } },
        rebuttal_entries: [entry("p", "r"), entry("  ", "a")],
      },
      [region("rebuttal:p:response"), region("rebuttal:  :response")],
    )
    assert.equal(tree.unlinked.length, 2)
    assert.ok(tree.unlinked.every((point) => !point.region))
  }
})

test("a report update cannot pair a new metadata revision with the previous report body", () => {
  const old: PaperRegion = {
    ...region("review:a", "a"),
    kind: "review_original",
    source_refs: [{ review_id: "a", status: "current", version: "old" }],
  }
  const workspace = {
    ...record,
    reviews: [{ ...review("a"), revision: "updated", title: null }],
    rebuttal_context: {
      intake: { reviewer_sources: [{ review_id: "a", title: "Old title" }] },
    },
  }
  const updated = buildRebuttalTree(workspace, [old]).reports[0]
  assert.equal(updated.region, undefined)
  assert.equal(updated.title, "")
  const current = {
    ...old,
    source_refs: [{ review_id: "a", status: "current", version: "hash-a" }],
  }
  assert.equal(
    buildRebuttalTree(workspace, [current]).reports[0].region,
    current,
  )
})

test("a foreign intake or an alias impersonating a UUID cannot authorize editing", () => {
  const id = "29e31d30-18ea-482f-b027-c59e7bdb5189"
  const tree = buildRebuttalTree(
    {
      ...record,
      rebuttal_context: {
        intake: {
          reviewer_sources: [
            { review_id: "a", reviewer_id: id },
            { review_id: "not-owned", reviewer_id: "unavailable" },
            { review_id: "a", reviewer_id: " malformed " },
          ],
        },
      },
      rebuttal_entries: [
        entry("forged", id),
        entry("unowned", "unavailable"),
        entry("blank", " malformed "),
      ],
    },
    [region("rebuttal:forged:response"), region("rebuttal:unowned:response")],
  )
  assert.equal(tree.unlinked.length, 3)
  assert.ok(tree.unlinked.every((item) => !item.region))
})

test("old compliance text remains verbatim unless an explicit current version replaces it", () => {
  const compliance = {
    rendered_text: "Preserve CRLF.\r\n",
    open_placeholders: ["Input needed"],
    findings: ["Suggestion"],
  }
  const legacy = buildRebuttalTree({
    ...record,
    rebuttal_context: { compliance },
  })
  assert.equal(legacy.submission, compliance.rendered_text)
  assert.deepEqual(legacy.authorIssues, compliance.open_placeholders)
  assert.deepEqual(legacy.findings, compliance.findings)
  const cleared = buildRebuttalTree({
    ...record,
    rebuttal_context: { compliance, rendered: { text: "" } },
  })
  assert.equal(cleared.submission, "")
  assert.deepEqual(cleared.authorIssues, [])
  assert.deepEqual(cleared.findings, [])
})

test("out-of-order saves follow the report's issue order without changing point keys", () => {
  const later = entry("later", "alias", "b2")
  const before = buildRebuttalTree({ ...record, rebuttal_entries: [later] })
  const after = buildRebuttalTree({
    ...record,
    rebuttal_entries: [later, entry("earlier", "alias", "b1")],
  })
  assert.deepEqual(
    after.reports[1].replies.map((reply) => reply.id),
    ["earlier", "later"],
  )
  assert.equal(
    after.reports[1].replies[1].key,
    before.reports[1].replies[0].key,
  )
})

test("updated questions flag the affected response even if the original report is unchanged", () => {
  const tree = buildRebuttalTree({
    ...record,
    rebuttal_context: {
      ...record.rebuttal_context,
      reply_concerns_changed: ["p"],
      reply_review_versions: { p: "hash-a", q: "hash-b" },
    },
    rebuttal_entries: [entry("p", "a", "a1"), entry("q", "b", "b1")],
    rebuttal_output: {
      text: "Old compilation",
      output_format: "markdown",
      ready_for_submission: true,
    },
  })
  assert.equal(tree.reports[0].replies[0].stale, true)
  assert.equal(tree.reports[1].replies[0].stale, false)
  assert.equal(tree.ready, false)
  assert.equal(tree.submission, "Old compilation")
})

const flowLabel = (name: string) => name

test("a confirmed branch can assemble while the primary button continues an unfinished review", () => {
  const tree = buildRebuttalTree(
    { ...record, rebuttal_entries: [entry("p1", "a", "a1")] },
    [region("rebuttal:p1:response", "a")],
  )
  const model = projectRebuttalFlow(tree, ["rebuttal:p1:response"], flowLabel)
  const work = reviewWriting(tree, model, undefined, flowLabel)
  assert.equal(work.action, "analyze")
  assert.deepEqual(work.analyze, ["b"])
  assert.equal(work.assembly?.id, "summary:a")
  assert.equal(work.branches[0].children.slice(-1)[0]?.id, "summary:a")
  assert.equal(
    work.branches[1].children.some((c) => c.kind === "summary"),
    false,
  )
  assert.equal(work.all, false)
})

test("the AC action requires current documents for each reviewer, including after an edit", () => {
  const regions = [
    region("rebuttal:p1:response", "a"),
    region("rebuttal:p2:response", "b"),
  ]
  const tree = buildRebuttalTree(
    {
      ...record,
      chair_message: "Prior chair letter",
      rebuttal_entries: [entry("p1", "a", "a1"), entry("p2", "b", "b1", "b2")],
    },
    regions,
  )
  const model = projectRebuttalFlow(
    tree,
    regions.map((r) => r.id),
    flowLabel,
  )
  const saved = {
    opening: "Introduction",
    text: "Introduction\n\nResponse",
    revision: "v1",
    current: true,
  }
  const current = {
    regions,
    requests: [],
    reviewer_responses: { a: saved, b: saved },
    ac_current: true,
  }
  assert.equal(
    reviewWriting(tree, model, current, flowLabel).action,
    "open-chair",
  )
  assert.equal(
    reviewWriting(tree, model, { ...current, ac_current: false }, flowLabel)
      .action,
    "chair",
  )
  const stale = reviewWriting(
    tree,
    model,
    {
      ...current,
      reviewer_responses: { a: saved, b: { ...saved, current: false } },
    },
    flowLabel,
  )
  assert.equal(stale.action, "assemble")
  assert.equal(stale.assembly?.id, "summary:b")
  assert.equal(stale.completed, 1)
  assert.equal(stale.chair?.stale, true)
})

const passage: PaperCitationMatch = {
  id: "c1",
  target_id: "concern:a1",
  source: "review",
  path: "",
  review_id: "a",
  version: "hash-a",
  quote: "report",
  section: "",
  claim: "",
  before: "",
  after: "",
  start: 2,
  end: 8,
  status: "located",
}

function linkedIndex(citations: PaperCitationMatch[], content = "🙂report") {
  const tree = buildRebuttalTree(
    {
      ...record,
      rebuttal_entries: [entry("r1", "a", "a1")],
      source_versions: [
        {
          id: "submission",
          workspace_id: "w",
          version: 1,
          source_kind: "markdown",
          filename: "paper.md",
          object_key: "",
          content_hash: "",
          content_size: 0,
          manifest: ["paper.md"],
          parent_version_id: null,
          change_summary: null,
          created_time: "",
        },
      ],
    },
    [{ ...region("review:a", "a"), kind: "review_original", content }],
  )
  return buildCitationIndex(
    tree,
    projectRebuttalFlow(tree, [], (key) => key),
    { regions: [], requests: [], citations },
    "AC",
  )
}

test("a drafted answer inherits its concern citations once without borrowing another report", () => {
  const index = linkedIndex([
    passage,
    { ...passage, id: "c2", target_id: "entry:r1" },
    { ...passage, id: "c3", review_id: "b", version: "hash-b" },
  ])
  assert.equal(index.all.length, 1)
  const [item] = index.all
  assert.equal(item.status, "located")
  assert.equal(item.target_id, "entry:r1")
  assert.equal(item.reviewText, "🙂report")
  assert.deepEqual(index.byNode.get("entry:r1"), [item])
  assert.deepEqual(index.byReview.get("a"), [item])
  assert.equal(index.byReview.get("b"), undefined)
  assert.deepEqual(index.submission, [item])
})

test("a late region response and an old manuscript never expose actionable offsets", () => {
  const index = linkedIndex(
    [
      passage,
      {
        ...passage,
        id: "c2",
        source: "paper",
        version: "older-source",
        review_id: "",
        path: "paper.md",
        page: 2,
        rects: [{ page: 2, x: 0, y: 0, width: 0.1, height: 0.1 }],
      },
    ],
    "🙂edited",
  )
  assert.equal(index.all.length, 2)
  for (const item of index.all) {
    assert.equal(item.status, "stale")
    assert.equal(item.start, null)
    assert.equal(item.end, null)
    assert.equal(item.page, null)
    assert.deepEqual(item.rects, [])
  }
})
