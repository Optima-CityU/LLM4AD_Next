import assert from "node:assert/strict"
import test from "node:test"

import type { AutoDesignFileResponse } from "../src/client"
import {
  capturePassage,
  checkPassages,
  matchesPassage,
} from "../src/components/AutoDesign/DesignFileNotesModel.ts"

const file: AutoDesignFileResponse = {
  area: "draft",
  path: "solver/search.py",
  revision: "abc123",
  content: "😀 intro\r\nsame\r\nsame\r\n值 = 42\nlast",
  start_line: 1,
  end_line: 5,
  total_lines: 5,
}
const display = file.content.replaceAll("\r\n", "\n")
const start = display.lastIndexOf("same")
const end = display.indexOf("last")

test("the second occurrence keeps exact UTF-16 positions and CRLF, excluding the next line", () => {
  const passage = capturePassage(file, start, end)
  assert.deepEqual(passage, {
    path: file.path,
    revision: file.revision,
    start: file.content.lastIndexOf("same"),
    end: file.content.indexOf("last"),
    startLine: 3,
    endLine: 4,
    original_text: "same\r\n值 = 42\n",
  })
  assert.ok(matchesPassage(passage!, file))
})

test("empty, whitespace, out-of-range, half-surrogate, partial and unversioned sources cannot be bound", () => {
  for (const [from, to] of [
    [0, 0],
    [0, 1],
    [1, 3],
    [2, 3],
    [10, 7],
    [-1, 3],
    [0, display.length + 1],
  ])
    assert.equal(capturePassage(file, from, to), undefined)
  for (const change of [
    { area: "references" as const },
    { revision: null },
    { revision: "" },
    { start_line: 2 },
    { end_line: 4 },
  ])
    assert.equal(capturePassage({ ...file, ...change }, 0, 2), undefined)
})

test("mixed CR, LF, CRLF and Unicode line separators track the file reader's one-based lines", () => {
  const source = { ...file, content: "甲\r乙\n丙\r\n丁\u2028戊" }
  const selected = capturePassage(source, 4, 9)!
  assert.equal(selected.startLine, 3)
  assert.equal(selected.endLine, 5)
  assert.equal(selected.original_text, "丙\r\n丁\u2028戊")
})

test("equality of the quote alone never substitutes for the original revision, path or line", () => {
  const passage = capturePassage(file, start, end)!
  for (const change of [
    { revision: "new" },
    { path: "other.py" },
    { area: "references" as const },
    { content: file.content.replace("42", "43") },
    { content: file.content.replace("intro", "\nntro") },
  ]) {
    assert.equal(matchesPassage(passage, { ...file, ...change }), false)
  }
})

test("batch verification reads each path once and reports individual stale and unavailable ranges", async () => {
  const passage = capturePassage(file, start, end)!
  const notes = [
    passage,
    { ...passage, revision: "old" },
    { ...passage, path: "missing.py" },
  ]
  const reads: string[] = []
  const result = await checkPassages(notes, async (path) => {
    reads.push(path)
    if (path !== file.path) throw Error("gone")
    return file
  })
  assert.deepEqual(reads, [file.path, "missing.py"])
  assert.deepEqual(result.stale, [notes[1]])
  assert.deepEqual(result.unavailable, ["missing.py"])
})
