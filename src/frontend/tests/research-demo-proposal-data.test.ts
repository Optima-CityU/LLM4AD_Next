import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import test from "node:test"
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs"
import {
  proposalData,
  proposalPdf,
} from "../src/components/ResearchDemo/proposalData.ts"

const choices = [[], [0], [1], [0, 1]]
const priorities = ["time", "distance"] as const
const layouts = ["reading", "formal"] as const

test("both priorities use the canonical chapter paths, evidence and matching targets", () => {
  const paths = proposalData(true, "time", []).chapters.map(
    ({ title }, i) => `${i + 1}-${title}.md`,
  )
  assert.equal(paths.length, 9)
  assert.equal(paths[6], "7-研究方法.md")
  for (const zh of [true, false]) {
    for (const priority of priorities) {
      const { chapters } = proposalData(zh, priority, [])
      assert.deepEqual(
        chapters.map((c) => c.path),
        paths,
      )
      const citations = new Set(
        chapters
          .filter((c) => c.id !== "S4")
          .flatMap((c) => c.body.match(/\[\d+\]/g) ?? []),
      )
      assert.deepEqual([...citations], ["[1]", "[2]", "[3]"])
      assert.deepEqual(chapters[3].body.match(/^\[\d+\]/gm), [...citations])
      const objective = chapters[5].body
      if (priority === "time") {
        assert.match(objective, /3%/)
        assert.match(objective, /12\.5% \| 10\.0% \| −20%/)
        assert.match(objective, /120\.0 km \| 121\.2 km \| \+1%/)
        assert.match(objective, /2\.5 (个百分点|percentage points)/)
      } else {
        assert.match(objective, /不高于基线|No increase/)
        assert.doesNotMatch(objective, /121\.2|10\.0%/)
      }
    }
  }
})

test("acceptance changes just the selected methods passages, independently of order", () => {
  for (const zh of [true, false]) {
    for (const priority of priorities) {
      const draft = proposalData(zh, priority, [])
      const methods = draft.chapters[6].body
      assert.equal(draft.edits.length, 2)
      for (const edit of draft.edits) {
        assert.equal(methods.split(edit.quote).length, 2)
        assert.ok(methods.split("\n\n").includes(edit.quote))
      }
      for (const applied of choices) {
        const body = applied.reduce((current, index) => {
          const { quote, replacement } = draft.edits[index]
          return current.replace(quote, replacement)
        }, methods)
        const chapters = draft.chapters.map((c) =>
          c.id === "S7" ? { ...c, body } : c,
        )
        assert.deepEqual(proposalData(zh, priority, applied), {
          ...draft,
          chapters,
        })
      }
      assert.equal(
        proposalPdf(zh, priority, [1, 0, 0], "reading"),
        proposalPdf(zh, priority, [0, 1], "reading"),
      )
    }
  }
})

function text(value: string) {
  return value.normalize("NFKC").replace(/\s/g, "")
}

async function readProof(data: Uint8Array, name: string) {
  const task = getDocument({ data })
  try {
    const doc = await task.promise
    assert.equal(doc.numPages, 2, name)
    const pages: string[] = []
    for (const n of [1, 2]) {
      const page = await doc.getPage(n)
      const { items } = await page.getTextContent()
      const printed = text(
        items.map((item) => ("str" in item ? item.str : "")).join(""),
      )
      assert.ok(printed.includes("DEMO") && printed.includes(`0${n}/02`), name)
      assert.match(printed, /虚构研究|Fictionalstudy/, name)
      pages.push(printed)
    }
    return pages
  } finally {
    await task.destroy()
  }
}

// PDF text extraction keeps table cells and equation glyphs but drops delimiters.
function printedBody(markdown: string) {
  return markdown
    .replace(/^\|[| :-]+\|$/gm, "")
    .replace(/\|/g, "")
    .replace(/\$\$[\s\S]*?\$\$/, "L=NlateN,D=∑rdr")
}

test("every two-page sample contains the selected chapters, metrics, equation and watermark", async () => {
  const root = new URL("../public/demo/proposal/", import.meta.url)
  const files = new Set<string>()
  let bytes = 0
  for (const zh of [false, true]) {
    for (const priority of priorities) {
      for (const applied of choices) {
        const { title, chapters } = proposalData(zh, priority, applied)
        for (const layout of layouts) {
          const path = proposalPdf(zh, priority, applied, layout)
          assert.match(path, /^\/demo\/proposal\/[\w-]+-[a-f0-9]+\.pdf$/)
          const name = path.slice("/demo/proposal/".length)
          files.add(name)
          const data = new Uint8Array(await readFile(new URL(name, root)))
          bytes += data.length
          const pages = await readProof(data, name)
          assert.ok(pages[0].includes(text(title)), name)
          assert.match(
            pages[0],
            layout === "formal"
              ? /科研项目申请书|RESEARCHAPPLICATION/
              : /研究计划书|RESEARCHPROPOSAL/,
            name,
          )
          for (const [i, chapter] of chapters.entries()) {
            const expected = text(chapter.title + printedBody(chapter.body))
            assert.ok(
              pages[i < 5 ? 0 : 1].includes(expected),
              `${name} ${chapter.id}`,
            )
          }
        }
      }
    }
  }
  assert.equal(files.size, 32)
  assert.deepEqual(
    new Set((await readdir(root)).filter((f) => f.endsWith(".pdf"))),
    files,
  )
  assert.ok(bytes <= 6_000_000)
})
