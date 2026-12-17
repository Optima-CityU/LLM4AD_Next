import assert from "node:assert/strict"
import { test } from "node:test"
import {
  deriveProposalGuidance,
  type ProposalGuidanceInput,
} from "../src/lib/proposalGuidance.ts"
import type { ProposalWritingEvent } from "../src/lib/proposalWritingLog.ts"

const upstreamPaths = [
  "1-研究目的与意义.md",
  "2-国内外研究现状.md",
  "3-应用前景与学术价值.md",
  "4-参考文献.md",
  "5-研究基础与条件.md",
  "6-研究目标与内容.md",
  "7-研究方法.md",
  "8-可行性分析.md",
  "9-创新点与计划.md",
]

function upstream(drafted: readonly string[] = []) {
  return upstreamPaths.map((path, index) => {
    const id = `S${index + 1}`
    return {
      id,
      title: path,
      path,
      status: "not_started",
      has_content: drafted.includes(id),
    }
  })
}

const state = (phase: unknown, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ current_phase: phase, ...fields })

const log = (...entries: ProposalWritingEvent[]) =>
  JSON.stringify({ schemaVersion: 1, entries })

function event(
  id: string,
  fields: Partial<ProposalWritingEvent> = {},
): ProposalWritingEvent {
  return { id, kind: "checkpoint", title: `Checkpoint ${id}`, ...fields }
}

function derive(input: Partial<ProposalGuidanceInput> = {}) {
  return deriveProposalGuidance({
    stateText: state(0),
    logText: log(),
    chapters: upstream(),
    manifest: [...upstreamPaths, "proposal-state.json", "proposal-log.json"],
    hasStarted: false,
    ...input,
  })
}

test("fresh seeded files and the author brief do not count as work", () => {
  assert.deepEqual(
    derive({
      stateText: state(0, { project_info: { topic: "Author brief" } }),
    }),
    {
      milestone: "new",
      stateStatus: "valid",
      currentPhase: 0,
      completedMilestones: [],
      needsAuthor: null,
      primaryChapterPath: null,
      review: { drafted: 0, total: 9, unresolved: [] },
    },
  )
  assert.equal(derive({ hasStarted: true }).milestone, "direction")
})

test("saved evidence at phase 0 is resumable without an in-memory start signal", () => {
  const guidance = derive({ chapters: upstream(["S4"]) })
  assert.equal(guidance.milestone, "evidence")
  assert.equal(guidance.currentPhase, 0)
  assert.equal(guidance.primaryChapterPath, upstreamPaths[3])
  assert.equal(guidance.needsAuthor, null)
})

test("saved phase recommends work without requiring preceding chapters", () => {
  const milestones = [
    "evidence",
    "evidence",
    "plan",
    "draft",
    "draft",
    "review",
  ]
  for (const [index, milestone] of milestones.entries()) {
    const phase = index + 1
    const guidance = derive({ stateText: state(phase) })
    assert.equal(guidance.milestone, milestone)
    assert.equal(guidance.currentPhase, phase)
    assert.equal(guidance.review.drafted, 0)
    assert.equal(guidance.needsAuthor, null)
  }
})

test("resume the current explicit phase review over old or unrelated pending items", () => {
  const guidance = derive({
    stateText: state(4, {
      phase_reviews: {
        3: { status: "awaiting_author", summary: "Old choice" },
        4: {
          status: "awaiting_author",
          summary: "Evaluation plan saved; choose a metric.",
          options: ["Accuracy", "Calibration"],
          author_choice: null,
        },
        5: { status: "awaiting_author", summary: "Not the current phase" },
      },
    }),
    logText: log(
      event("old", { phase: "Phase 3", openQuestions: ["Old question?"] }),
      event("metric", { phase: "Phase 4", openQuestions: ["Which metric?"] }),
      event("future", {
        phase: "Phase 5",
        openQuestions: ["Future question?"],
      }),
      event("followup", { openQuestions: ["Another future question?"] }),
    ),
    chapters: upstream(["S4", "S7"]),
  })
  assert.equal(guidance.milestone, "draft")
  assert.equal(guidance.primaryChapterPath, upstreamPaths[6])
  assert.deepEqual(guidance.needsAuthor, {
    source: "phase_review",
    phase: 4,
    summary: "Evaluation plan saved; choose a metric.",
    options: ["Accuracy", "Calibration"],
    questions: ["Which metric?"],
  })
  assert.deepEqual(guidance.review, {
    drafted: 2,
    total: 9,
    unresolved: ["Which metric?"],
  })
})

test("an awaiting phase status is meaningful without a saved chapter or summary", () => {
  const guidance = derive({
    stateText: state(0, {
      phase_reviews: { 0: { status: "awaiting_author" } },
    }),
  })
  assert.equal(guidance.milestone, "direction")
  assert.deepEqual(guidance.needsAuthor, {
    source: "phase_review",
    phase: 0,
    summary: null,
    options: [],
    questions: [],
  })
})

test("ledger append order, not timestamps, determines the latest recorded questions", () => {
  const entries = [
    event("first", {
      phase: "Phase 4",
      recordedAt: "2026-12-04",
      openQuestions: ["Superseded question?"],
    }),
    event("second", {
      recordedAt: "2026-11-20",
      summary: "New methods checkpoint",
      openQuestions: [" Confirm the cohort. ", "", "Confirm the cohort."],
    }),
    event("decision", { kind: "author_decision", title: "Continue drafting" }),
  ]
  const guidance = derive({ stateText: state(4), logText: log(...entries) })
  assert.deepEqual(guidance.needsAuthor, {
    source: "ledger",
    phase: 4,
    summary: "New methods checkpoint",
    options: [],
    questions: ["Confirm the cohort."],
  })
  const cleared = derive({
    stateText: state(4),
    logText: log(...entries, event("settled", { openQuestions: [] })),
  })
  assert.equal(cleared.needsAuthor, null)
  assert.deepEqual(cleared.review.unresolved, [])
})

test("advancing to a saved phase does not repeat another phase's requests", () => {
  const guidance = derive({
    stateText: state(3, {
      phase_reviews: {
        2: { status: "awaiting_author" },
        3: { status: "confirmed", summary: "Not awaiting input" },
      },
    }),
    logText: log(
      event("past", { phase: "Phase 2", openQuestions: ["Past question?"] }),
      event("work", { phase: "Phase 3" }),
    ),
  })
  assert.equal(guidance.needsAuthor, null)
  assert.deepEqual(guidance.review.unresolved, [])
})

test("missing or malformed state preserves saved drafts without inventing a phase", () => {
  const legacy = {
    id: "document",
    title: "Legacy proposal",
    path: "old/proposal.md",
    has_content: true,
  }
  for (const stateText of [
    undefined,
    null,
    "",
    "{incomplete",
    "[]",
    "{}",
    state(9),
    state("4"),
  ]) {
    const guidance = derive({
      stateText,
      chapters: [legacy],
      manifest: [legacy.path],
    })
    assert.equal(
      guidance.stateStatus,
      stateText == null ? "missing" : "malformed",
    )
    assert.equal(guidance.currentPhase, null)
    assert.equal(guidance.milestone, "draft")
    assert.equal(guidance.primaryChapterPath, legacy.path)
    assert.equal(guidance.needsAuthor, null)
    assert.deepEqual(guidance.review, { drafted: 1, total: 1, unresolved: [] })
  }
})

test("a valid ledger guides recovery from unreadable state but does not impersonate it", () => {
  const guidance = derive({
    stateText: "{incomplete",
    logText: log(
      event("past", { phase: "Phase 3", openQuestions: ["Past question?"] }),
      event("current", { phase: "Phase 6 — Review", affectedChapters: ["S7"] }),
      event("question", {
        openQuestions: ["Does the claim match the method?"],
      }),
    ),
    chapters: upstream(["S1", "S7"]),
  })
  assert.equal(guidance.currentPhase, null)
  assert.equal(guidance.milestone, "review")
  assert.equal(guidance.needsAuthor?.phase, 6)
  assert.deepEqual(guidance.needsAuthor?.questions, [
    "Does the claim match the method?",
  ])
  assert.equal(guidance.primaryChapterPath, upstreamPaths[6])
})

test("counts and next links use only distinct active Markdown chapters with measured content", () => {
  const empty = {
    id: "S2",
    title: "Empty",
    path: "empty.md",
    status: "finalized",
  }
  const written = {
    id: "S3",
    title: "Written",
    path: "nested/real.markdown",
    has_content: true,
  }
  const guidance = derive({
    stateText: state(1, {
      sections: { S2: { file: "phantom.md", status: "finalized" } },
    }),
    logText: log(
      event("ref", { affectedChapters: ["empty.md", "nested/real.markdown"] }),
    ),
    chapters: [
      { ...empty, has_content: false },
      { ...written, id: "S1", path: "missing.md" },
      written,
      { ...written, id: "duplicate" },
      { ...written, path: "proposal-log.json" },
    ],
    manifest: [
      "empty.md",
      "nested/real.markdown",
      "phantom.md",
      "proposal-log.json",
    ],
  })
  assert.equal(guidance.primaryChapterPath, "nested/real.markdown")
  assert.equal(guidance.needsAuthor, null)
  assert.deepEqual(guidance.review, { drafted: 1, total: 2, unresolved: [] })
})

test("green roadmap steps require explicit completion of every grouped phase", () => {
  const guidance = derive({
    stateText: state(6, {
      phase_reviews: {
        0: { status: "confirmed" },
        1: { status: "completed" },
        2: { status: "approved" },
        3: { status: "awaiting_author" },
        4: { status: "completed" },
        6: { status: "awaiting_author" },
      },
    }),
  })
  assert.deepEqual(guidance.completedMilestones, ["direction", "evidence"])
  assert.equal(guidance.currentPhase, 6)
  assert.equal(guidance.needsAuthor?.source, "phase_review")
})

test("a later phase or chapter draft does not imply completed roadmap steps", () => {
  assert.deepEqual(
    derive({ stateText: state(6), chapters: upstream(["S1", "S4", "S7"]) })
      .completedMilestones,
    [],
  )
  assert.deepEqual(
    derive({
      logText: log(event("saved", { phase: "Phase 0", status: "completed" })),
    }).completedMilestones,
    [],
  )
})

test("an explicit phase decision can complete a step and state can reopen it", () => {
  const logText = log(
    event("decision", {
      kind: "author_decision",
      phase: "Phase 0",
      status: "confirmed",
    }),
  )
  assert.deepEqual(derive({ logText }).completedMilestones, ["direction"])
  assert.deepEqual(
    derive({
      logText,
      stateText: state(0, {
        phase_reviews: { 0: { status: "awaiting_author" } },
      }),
    }).completedMilestones,
    [],
  )
})

test("invalid ledgers never supply questions or advance the milestone", () => {
  const entry = event("duplicate", {
    phase: "Phase 6",
    openQuestions: ["Not durable?"],
  })
  for (const logText of ["{}", "{invalid", log(entry, entry)]) {
    const guidance = derive({ stateText: undefined, logText, hasStarted: true })
    assert.equal(guidance.milestone, "direction")
    assert.equal(guidance.needsAuthor, null)
    assert.deepEqual(guidance.review.unresolved, [])
  }
})

test("saved work stays specific to the present milestone and the active manifest", () => {
  for (const [phase, ids] of [
    [0, ["S4"]],
    [1, ["S1", "S2", "S3", "S4"]],
    [2, ["S1", "S2", "S3", "S4"]],
    [3, ["S1", "S2", "S3", "S6"]],
    [4, upstream().map((chapter) => chapter.id)],
    [5, upstream().map((chapter) => chapter.id)],
  ] as const) {
    const result = derive({
      stateText: state(phase, { project_info: { topic: "  Author topic  " } }),
      logText: log(
        event("old", {
          phase: "Phase 6",
          summary: "Past",
          evidence: ["Other"],
        }),
        event("now", {
          phase: String(phase),
          summary: "Saved",
          evidence: ["Study", "", "Study"],
        }),
      ),
    })
    assert.equal(result.stage?.topic, "Author topic")
    assert.equal(result.stage?.summary, "Saved")
    assert.deepEqual(result.stage?.evidence, ["Study"])
    assert.deepEqual(
      result.stage?.chapters.map((chapter) => chapter.id),
      ids,
    )
    assert.deepEqual(result.completedMilestones, [])
  }
})

test("options-only decisions retain their step and explicit questions without duplicating a ledger question", () => {
  const result = derive({
    chapters: upstream(["S4"]),
    stateText: state(0, {
      phase_reviews: {
        0: { status: "awaiting_author", options: [" A ", "B", "A"] },
      },
    }),
  })
  assert.equal(result.milestone, "direction")
  assert.deepEqual(result.needsAuthor?.options, ["A", "B"])
  assert.equal(result.needsAuthor?.summary, null)
  const combined = derive({
    stateText: state(3, {
      phase_reviews: {
        3: {
          status: "awaiting_author",
          questions: ["Which method?", "Which test?"],
        },
      },
    }),
    logText: log(event("both", { phase: "3", openQuestions: ["Which test?"] })),
  })
  assert.deepEqual(combined.needsAuthor?.questions, [
    "Which method?",
    "Which test?",
  ])
  assert.deepEqual(combined.review.unresolved, combined.needsAuthor?.questions)
})
