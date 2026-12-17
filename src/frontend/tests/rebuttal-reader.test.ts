import assert from "node:assert/strict"
import { test } from "node:test"
import type { Citation } from "../src/lib/rebuttalCitations"
import {
  readerMainPath,
  readerPath,
  readerSegments,
  readerStatus,
  sectionLine,
  sourceLines,
  validRect,
} from "../src/lib/rebuttalReader.ts"

const source = {
  id: "v2",
  manifest: [
    "project_context/main.md",
    "paper.tex",
    "dir/.llm4ad-directory",
    "draft.typ",
  ],
  workspace_id: "w",
  content_hash: "sha",
}
const citation: Citation = {
  id: "first",
  label: "R1",
  source: "paper",
  path: "paper.tex",
  version: "v2",
  title: "Paper",
  status: "located",
  quote: "🎯\r\n",
  start: 1,
  end: 5,
  section: "",
  before: "",
  after: "",
  rects: [],
  claim: "",
  page: null,
  target_id: "entry:p",
  review_id: "",
}

test("file paths resolve only under the active manifest, without selecting a similarly named supplement", () => {
  assert.equal(readerMainPath(source), "paper.tex")
  assert.equal(readerMainPath(source, "source/draft.typ"), "draft.typ")
  for (const path of [
    "https://example.invalid/test.md",
    "dir/.llm4ad-directory",
    "../paper.tex",
    "draft.tex",
  ])
    assert.equal(readerPath(source, path), undefined)
  assert.equal(readerStatus({ ...citation, version: "v1" }, source), "stale")
  assert.equal(readerStatus({ ...citation, version: "" }, source), "unverified")
})

test("nested and adjacent exact ranges preserve a lossless UTF-16 projection", () => {
  const text = "A🎯\r\nB"
  const segments = readerSegments(text, [
    citation,
    { ...citation, id: "inner", quote: "🎯", end: 3 },
    { ...citation, id: "next", quote: "B", start: 5, end: 6 },
    { ...citation, id: "wrong", quote: "??" },
    { ...citation, id: "ambiguous", status: "ambiguous" },
    { ...citation, id: "old", status: "stale" },
  ])
  assert.equal(segments.map((piece) => piece.text).join(""), text)
  assert.deepEqual(
    segments.map((piece) => piece.matches.map((item) => item.id)),
    [[], ["first", "inner"], ["first"], ["next"]],
  )
})

test("line map keeps original bytes and gives no false precision to ambiguous headings", () => {
  const text =
    "🎯\r\n# Data sheet\n\\section{Résumé}\r= Conclusion\n## Setup\n## Setup\n"
  const lines = sourceLines(text)
  assert.equal(lines.map((line) => line.text).join(""), text)
  assert.equal(sectionLine(lines, "data-sheet"), 4)
  assert.equal(
    sectionLine(lines, "R%C3%A9sum%C3%A9"),
    text.indexOf("\\section"),
  )
  assert.equal(sectionLine(lines, "Conclusion"), text.indexOf("= Conclusion"))
  assert.equal(sectionLine(lines, "Setup"), undefined)
  assert.equal(sectionLine(lines, ""), undefined)
})

test("page rectangles must be nonempty and in bounds", () => {
  const rect = { x: 0.1, y: 0.3, width: 0.9, height: 0.1, page: 2 }
  assert.ok(validRect(rect, 2))
  for (const bad of [
    { page: 0 },
    { page: 3 },
    { x: -0.1 },
    { width: 0 },
    { width: 0.91 },
    { height: Number.NaN },
  ])
    assert.equal(validRect({ ...rect, ...bad }, 2), false)
})
