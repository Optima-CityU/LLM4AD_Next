import { expect, test } from "bun:test"

import {
  parseProposalWritingLedger,
  parseProposalWritingLog,
} from "../src/lib/proposalWritingLog"

test("accepts the empty seed and preserves JSON event order and missing fields", () => {
  expect(
    parseProposalWritingLedger('{"schemaVersion":1,"entries":[]}'),
  ).toEqual({ ok: true, entries: [] })
  const entries = [
    {
      id: "z",
      kind: "checkpoint",
      title: "Saved method",
      recordedAt: "2026-12-03T09:00:00+08:00",
      affectedChapters: ["S3"],
    },
    {
      id: "a",
      kind: "author_decision",
      title: "Keep the draft",
      summary: "Use the shorter method",
      openQuestions: [],
    },
  ]
  expect(
    parseProposalWritingLedger(JSON.stringify({ schemaVersion: 1, entries })),
  ).toEqual({ ok: true, entries })
})

test("rejects invalid JSON, unknown versions, malformed entries and duplicate IDs", () => {
  const base = { id: "event-1", kind: "recovery", title: "Restored" }
  for (const input of [
    "{",
    '{"schemaVersion":2,"entries":[]}',
    JSON.stringify({
      schemaVersion: 1,
      entries: [base, { ...base, title: "Repeat" }],
    }),
    JSON.stringify({ schemaVersion: 1, entries: [{ ...base, title: " " }] }),
    JSON.stringify({
      schemaVersion: 1,
      entries: [{ ...base, openQuestions: [1] }],
    }),
    JSON.stringify({
      schemaVersion: 1,
      entries: [{ ...base, kind: "invented" }],
    }),
  ]) {
    expect(parseProposalWritingLedger(input)).toEqual({ ok: false })
  }
})

test("the initial saved template and empty Markdown have no writing entries", () => {
  expect(parseProposalWritingLog("# 申报书撰写日志\n")).toEqual([])
  expect(
    parseProposalWritingLog("\uFEFF\r\n  # Writing Log ###\r\n \r\n"),
  ).toEqual([])
  expect(
    parseProposalWritingLog("Proposal Writing Log\n====================\n"),
  ).toEqual([])
  expect(parseProposalWritingLog(" \n\t\n")).toEqual([])
})

test("reads bilingual metadata and keeps duplicate fields, body and file order", () => {
  const log = [
    "# 申报书撰写日志",
    "",
    "## 2026-12-04T15:30:00+08:00 — 保存研究方法",
    "- **阶段：** Phase 4",
    "- **方法**: Methods and evaluation",
    "- 状态：`draft_done`",
    "- 受影响章节：S7, S4",
    "- 摘要：保存评估计划和引用。",
    "- 待决事项：选择主要指标。",
    "- 待决事项：核对对照实验。",
    "",
    "### Evidence locators",
    "- Table 1, rows 2–4.",
    "- Reviewer note: Keep the uncertainty.",
    "  - Keep the nested point.",
    "",
    "## [2026-12-01] | Record author choice",
    "Stage: Phase 4",
    "Status: awaiting_author",
    "Open questions: Which metric?",
  ].join("\n")

  expect(parseProposalWritingLog(log)).toEqual([
    {
      kind: "entry",
      line: 3,
      title: "保存研究方法",
      headingTime: "2026-12-04T15:30:00+08:00",
      fields: [
        { name: "phase", value: "Phase 4" },
        { name: "method", value: "Methods and evaluation" },
        { name: "status", value: "`draft_done`" },
        { name: "chapters", value: "S7, S4" },
        { name: "summary", value: "保存评估计划和引用。" },
        { name: "pending", value: "选择主要指标。" },
        { name: "pending", value: "核对对照实验。" },
      ],
      body: "### Evidence locators\n- Table 1, rows 2–4.\n- Reviewer note: Keep the uncertainty.\n  - Keep the nested point.",
    },
    {
      kind: "entry",
      line: 17,
      title: "Record author choice",
      headingTime: "2026-12-01",
      fields: [
        { name: "phase", value: "Phase 4" },
        { name: "status", value: "awaiting_author" },
        { name: "pending", value: "Which metric?" },
      ],
      body: "",
    },
  ])
})

test("leaves unrecorded metadata absent and supports explicit heading styles", () => {
  const log = [
    "Entry: Capture a note",
    "---------------------",
    "Nothing was published.",
    "",
    "### 2026年12月3日：查看证据 ###",
    "",
    "### Save the bibliography",
    "- Summary: Record the new reference numbers.",
    "- Timestamp: At the author meeting",
    "",
    "## 记录：保留备选方案",
  ].join("\n")

  expect(parseProposalWritingLog(log)).toEqual([
    {
      kind: "entry",
      line: 1,
      title: "Capture a note",
      fields: [],
      body: "Nothing was published.",
    },
    {
      kind: "entry",
      line: 5,
      title: "查看证据",
      headingTime: "2026年12月3日",
      fields: [],
      body: "",
    },
    {
      kind: "entry",
      line: 7,
      title: "Save the bibliography",
      fields: [
        { name: "summary", value: "Record the new reference numbers." },
        { name: "time", value: "At the author meeting" },
      ],
      body: "",
    },
    {
      kind: "entry",
      line: 11,
      title: "保留备选方案",
      fields: [],
      body: "",
    },
  ])
})

test("preserves unknown text in the original order around structured entries", () => {
  const log = [
    "# Log",
    "Reference intake and chapter reviews completed.",
    "",
    "## 2026-12-03",
    "A recorded day with no other structured data.",
    "",
    "## Local conventions",
    "- Disposition: <never treat this as a status>  ",
    "",
    "## Entry: Final note",
    "Status:",
  ].join("\n")

  const items = parseProposalWritingLog(log)
  expect(items.map((item) => item.kind)).toEqual([
    "legacy",
    "entry",
    "legacy",
    "entry",
  ])
  expect(items[0]).toMatchObject({
    text: "Reference intake and chapter reviews completed.",
  })
  expect(items[1]).toMatchObject({
    title: "2026-12-03",
    headingTime: "2026-12-03",
    fields: [],
  })
  expect(items[2]).toMatchObject({
    text: "## Local conventions\n- Disposition: <never treat this as a status>  ",
  })
  expect(items[3]).toMatchObject({ fields: [], body: "Status:" })
  expect(parseProposalWritingLog("# An uncategorized heading\n")).toEqual([
    { kind: "legacy", line: 1, text: "# An uncategorized heading" },
  ])
})

test("does not interpret headings or fields in fenced or indented code", () => {
  const example = [
    "````md",
    "## 2026-12-04 — Not an event",
    "```",
    "Status: finalized",
    "````",
    "~~~md",
    "Entry: Still an example",
    "-----------------------",
    "Phase: 6",
    "~~~",
    "",
    "    ### Entry: Indented example",
    "    Status: draft_done",
  ].join("\n")

  expect(parseProposalWritingLog(example)).toEqual([
    { kind: "legacy", line: 1, text: example },
  ])
  expect(
    parseProposalWritingLog(`## Entry: One note\n- Sections: S2\n\n${example}`),
  ).toEqual([
    {
      kind: "entry",
      line: 1,
      title: "One note",
      fields: [{ name: "chapters", value: "S2" }],
      body: example,
    },
  ])
})
