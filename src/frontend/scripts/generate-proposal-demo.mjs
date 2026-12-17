// Regenerate offline with Node 24, Chrome, mutool 1.27, Noto Sans/Serif
// (including CJK SC) and Latin Modern Math. From the repository root run
// node src/frontend/scripts/generate-proposal-demo.mjs
// Add --thumbnails-only to refresh just the four template card images
// from page one of the existing, unedited, on-time example PDFs.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "@playwright/test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import Markdown from "react-markdown"
import katex from "rehype-katex"
import gfm from "remark-gfm"
import math from "remark-math"
import {
  proposalData,
  proposalPdf,
} from "../src/components/ResearchDemo/proposalData.ts"

const output = new URL("../public/demo/proposal/", import.meta.url)
const styles = `
@page { size: A4; margin: 0 }
* { box-sizing: border-box }
body, h1, h2, p { margin: 0 }
body {
  --ink: #142c39; --accent: #126860; --wash: #e7f3ee; --rule: #acc6bf;
  --sans: "Noto Sans", "Noto Sans CJK SC", sans-serif;
  color: var(--ink); font: 11.5pt/1.55 "Noto Serif", "Noto Serif CJK SC", serif;
  print-color-adjust: exact;
}
body:lang(zh) { font-size: 12pt; line-height: 1.72; text-align: justify }
article {
  width: 210mm; height: 296mm; padding: 15mm 19mm 13mm;
  position: relative; display: flex; flex-direction: column;
}
article + article { break-before: page }
header, footer, aside {
  font: 700 9pt/1.4 var(--sans); display: flex; align-items: center;
  justify-content: space-between; color: var(--accent); letter-spacing: .07em;
}
header { padding-bottom: 8pt; border-bottom: 1.6pt solid }
footer { padding-top: 8pt; border-top: .6pt solid var(--rule); margin-top: 20pt }
footer span { font-weight: 400; color: #425865; letter-spacing: .03em }
.mark {
  position: absolute; top: 50%; left: 50%; transform: translate(-50%,-50%) rotate(-34deg);
  font: 700 112pt/1 var(--sans); letter-spacing: .06em; color: var(--accent); opacity: .052
}
.cover { position: relative; padding: 20pt 0 18pt; border-bottom: .6pt solid var(--rule) }
h1 { max-width: 74%; font-size: 23pt; line-height: 1.22; letter-spacing: -.018em; text-wrap: balance }
h1:lang(zh) { font-size: 23pt; letter-spacing: .015em; text-align: left }
aside { margin-top: 12pt; font-size: 10pt; letter-spacing: .02em; justify-content: start; gap: 10pt }
aside span { border-left: 1px solid var(--rule); padding-left: 10pt; font-weight: 400 }
svg { position: absolute; width: 25%; right: 0; top: 50%; transform: translateY(-50%) }
main { margin-top: 18pt; display: flex; flex: 1; flex-direction: column; justify-content: space-between; gap: 12pt }
section { flex-shrink: 0 }
h2 { font: 700 13pt/1.35 var(--sans); color: var(--accent); text-align: left; margin-bottom: 4pt }
h2 span { display: inline-block; width: 24pt; font-size: 10pt; font-variant-numeric: tabular-nums }
p { text-wrap: pretty }
p + p { margin-top: 6pt }
.refs p { font: 10.5pt/1.55 var(--sans); color: #344b56 }
.refs p + p { margin-top: 3pt }
table { width: 100%; border-collapse: collapse; font: 10pt/1.35 var(--sans); margin: 8pt 0; text-align: left }
th, td { padding: 4pt 8pt; border-bottom: .6pt solid var(--rule); font-variant-numeric: tabular-nums }
th { background: var(--wash); color: var(--accent) }
math { display: block math; font: 13pt "Latin Modern Math", math; margin: 8pt 0 }

.formal { --ink: #1c2634; --accent: #233d60; --wash: #edf1f6; --rule: #98a8b9 }
.formal header { border-bottom: 3pt double }
.formal .cover { padding: 22pt 0 0; border: none }
.formal h1 { max-width: none; text-align: center; font-size: 20pt }
.formal aside { justify-content: center; margin-top: 13pt; gap: 16pt }
.formal aside span { padding-left: 16pt }
.formal main { border: 1pt solid var(--accent); gap: 0 }
.formal section { display: grid; grid-template-columns: 22% 1fr; flex: 1 0 auto; align-items: center }
.formal section + section { border-top: .6pt solid var(--rule) }
.formal h2 {
  font-size: 10.5pt; margin: 0; padding: 12pt 10pt; background: var(--wash);
  align-self: stretch; border-right: .6pt solid var(--rule); text-wrap: balance;
  display: flex; flex-direction: column; justify-content: center;
}
.formal h2 span { display: block; font: 700 15pt "Noto Serif"; margin-bottom: 5pt }
.formal section div { padding: 9pt 12pt; font-size: 10.8pt; line-height: 1.48 }
.formal section div:lang(zh) { font-size: 11.5pt; line-height: 1.68 }
.formal table { font-size: 9.5pt }
.formal th, .formal td { padding-inline: 5pt; border: .6pt solid var(--rule) }
`

const route = `<svg viewBox="0 0 150 90" fill="none" stroke-linecap="round">
  <path stroke="#cbded8" d="M0 16H148M15 43H128M0 72H150M20 0V86M54 6V88M94 1V86M130 4V82"/>
  <path stroke="#829c98" stroke-width="2" stroke-dasharray="3 5" d="M20 72H94V16H130"/>
  <path stroke="#126860" stroke-width="4" d="M20 72V51Q20 43 28 43H46Q54 43 54 35V24Q54 16 62 16H130"/>
  <g fill="white" stroke="#126860" stroke-width="3">
    <circle cx="20" cy="72" r="6"/><circle cx="54" cy="43" r="5"/>
  </g>
  <circle cx="130" cy="16" r="8" fill="#bf562a" stroke="white" stroke-width="2"/>
</svg>`

function render(zh, priority, applied, template) {
  const local = (cn, en) => (zh ? cn : en)
  const { title, chapters } = proposalData(zh, priority, applied)
  const formal = template === "formal"
  const label = formal
    ? local("科研项目申请书", "RESEARCH APPLICATION")
    : local("研究计划书", "RESEARCH PROPOSAL")
  const focus =
    priority === "time"
      ? local("准时送达优先", "On-time delivery first")
      : local("配送里程优先", "Distance first")
  const cover = `<div class="cover"><h1>${title}</h1>
    <aside>${focus}<span>${local("晚高峰", "Evening peak")}</span></aside>
    ${formal ? "" : route}</div>`
  const sections = chapters.map(({ title, body, id }, i) => {
    const content = renderToStaticMarkup(
      createElement(
        Markdown,
        {
          remarkPlugins: [gfm, math],
          rehypePlugins: [[katex, { output: "mathml" }]],
        },
        body,
      ),
    )
    return `<section class="${id === "S4" ? "refs" : ""}">
      <h2><span>0${i + 1}</span>${title}</h2><div>${content}</div></section>`
  })
  const pages = [sections.slice(0, 5), sections.slice(5)].map(
    (part, i) => `
    <article>
      <header>${label}<span>${i ? local("研究方案", "STUDY DESIGN") : local("立项依据", "RATIONALE")}</span></header>
      ${i ? "" : cover}
      <main>${part.join("")}</main>
      <footer><span>${local("演示样本  ·  虚构研究  ·  仅供练习", "Demo sample  ·  Fictional study  ·  For practice only")}</span>0${i + 1} / 02</footer>
      <div class="mark">DEMO</div>
    </article>`,
  )
  return `<!doctype html><html lang="${zh ? "zh-CN" : "en"}"><meta charset="utf-8">
    <title>DEMO · ${title}</title><style>${styles}</style><body class="${template}">${pages.join("")}</body></html>`
}

// Skia may encode a shared Noto glyph as a radical in the ToUnicode map.
// Restore searchable Chinese text before compressing the PDF object streams.
async function compact(pdf, dir) {
  const input = join(dir, "print.pdf")
  const expanded = join(dir, "expanded.pdf")
  const result = join(dir, "result.pdf")
  await writeFile(input, pdf)
  execFileSync("mutool", ["clean", "-d", input, expanded])
  const aliases = { "⻋": "车", "⻓": "长", "⻛": "风", "⻬": "齐" }
  const text = (await readFile(expanded, "latin1"))
    // Keep offsets stable and avoid shipping a fictitious creation date.
    .replace(/^ *\/(CreationDate|ModDate) \(D:.*\)$/gm, (s) =>
      " ".repeat(s.length),
    )
    .replace(/^(<[0-9A-F]{2}> )<(2[EF][0-9A-F]{2})>$/gm, (_, prefix, code) => {
      const glyph = String.fromCharCode(Number.parseInt(code, 16))
      const char = aliases[glyph] ?? glyph.normalize("NFKC")
      return `${prefix}<${char.charCodeAt(0).toString(16).toUpperCase()}>`
    })
  await writeFile(input, text, "latin1")
  execFileSync("mutool", [
    "clean",
    "-gggg",
    "-z",
    "-Z",
    "-e",
    "100",
    input,
    result,
  ])
  return readFile(result)
}

async function thumbnail(page, pdf, dir) {
  const source = join(dir, "sample.pdf")
  await writeFile(source, pdf)
  const png = execFileSync("mutool", [
    "draw",
    "-q",
    "-F",
    "png",
    "-w",
    "212",
    "-o",
    "-",
    source,
    "1",
  ])
  const image = await page.evaluate(async (base64) => {
    const img = new Image()
    img.src = `data:image/png;base64,${base64}`
    await img.decode()
    const canvas = document.createElement("canvas")
    canvas.width = img.width
    canvas.height = img.height
    canvas.getContext("2d").drawImage(img, 0, 0)
    return canvas.toDataURL("image/webp", 0.9)
  }, png.toString("base64"))
  assert.match(image, /^data:image\/webp;base64,/)
  return Buffer.from(image.split(",")[1], "base64")
}

const thumbnailsOnly = process.argv.includes("--thumbnails-only")
const browser = await chromium.launch({
  channel: "chrome",
  args: [
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND",
  ],
})
const files = new Map()
const dir = await mkdtemp(join(tmpdir(), "proposal-demo-"))
try {
  const page = await browser.newPage({ offline: true })
  await page.emulateMedia({ media: "print" })
  for (const zh of [false, true]) {
    for (const priority of thumbnailsOnly ? [] : ["time", "distance"]) {
      for (const applied of [[], [0], [1], [0, 1]]) {
        for (const template of ["reading", "formal"]) {
          const name = proposalPdf(zh, priority, applied, template)
            .split("/")
            .pop()
          await page.setContent(render(zh, priority, applied, template))
          const fits = await page.evaluate(async () => {
            await document.fonts.ready
            return Array.from(document.querySelectorAll("article")).every(
              (sheet) =>
                sheet.scrollWidth <= sheet.clientWidth &&
                sheet.getBoundingClientRect().bottom -
                  sheet.querySelector("footer").getBoundingClientRect()
                    .bottom >=
                  48,
            )
          })
          assert.ok(fits, `Overflow in ${name}`)
          const pdf = await page.pdf({
            printBackground: true,
            preferCSSPageSize: true,
          })
          files.set(name, await compact(pdf, dir))
        }
      }
    }
    for (const template of ["reading", "formal"]) {
      const name = proposalPdf(zh, "time", [], template).split("/").pop()
      const pdf = files.get(name) ?? (await readFile(new URL(name, output)))
      files.set(name.replace(".pdf", ".webp"), await thumbnail(page, pdf, dir))
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true })
  await browser.close()
}
assert.equal(files.size, thumbnailsOnly ? 4 : 36)
const total = [...files.values()].reduce((sum, pdf) => sum + pdf.length, 0)
console.log(`${files.size - 4} proofs, 4 thumbnails, ${total} bytes`)
assert.ok(total <= 6_000_000)
await mkdir(output, { recursive: true })
for (const [name, data] of files) await writeFile(new URL(name, output), data)
for (const name of await readdir(output)) {
  if (
    (!thumbnailsOnly || name.endsWith(".webp")) &&
    /^(en|zh)-(distance|time)-(reading|formal)-[0-9a-f]+\.(pdf|webp)$/.test(
      name,
    ) &&
    !files.has(name)
  ) {
    await unlink(new URL(name, output))
  }
}
