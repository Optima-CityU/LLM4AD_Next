import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type Server } from "node:http"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  type Browser,
  chromium,
  expect,
  type Locator,
  type Page,
} from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { build } from "vite"

import { proposalData } from "../src/components/ResearchDemo/proposalData.ts"
import { rebuttalData } from "../src/components/ResearchDemo/rebuttalData.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser, server: Server, origin: string

// Render the product dialogs on their actual providers, with only local method implementations.
const fixture = `
import {StrictMode,useState} from "react"
import {createRoot} from "react-dom/client"
import {createRootRoute,createRouter,createMemoryHistory,RouterProvider} from "@tanstack/react-router"
import "@/index.css"
import "@/i18n"
import {PaperDataProvider} from "@/hooks/paperServices"
import {PaperRegionProvider} from "@/components/Paper/PaperRegionWorkbench"
import ProposalFileDialog from "@/components/Paper/ProposalFileDialog"
import RebuttalAnnotations from "@/components/Paper/RebuttalAnnotations"
import {demoWorkspace,demoSnapshot} from "@/components/ResearchDemo/demoData"
import {proposalData} from "@/components/ResearchDemo/proposalData"
import {initial} from "@/components/ResearchDemo/proposalExercise"
import {useProposalGuide} from "@/components/ResearchDemo/proposalExerciseGuide"
import {rebuttalData} from "@/components/ResearchDemo/rebuttalData"
import {useDemoAnnotations} from "@/components/ResearchDemo/useDemoAnnotations"
import {useDemoSpotlight} from "@/components/ResearchDemo/useDemoSpotlight"

const manuscript=location.hash==="#rebuttal"
const zh=navigator.language.startsWith("zh")
const workspaceId="research-demo-local-"+(manuscript?"reply":window.copiedBatch?"copy":"chapter")
const scope="llm4ad:research-demo:browser:notes:"+workspaceId
const replyData=rebuttalData(zh)
const point=replyData.points.find(item=>item.id==="B.2")
const unexpected=()=>{throw new Error("Unexpected dispatch")}
window.calls=[]
function ChapterGuide({chapter,revision,accepted,edits,batches}){
  const guide=useProposalGuide({workspaceId,zh,state:{...initial,step:3,applied:accepted},
    history:false,reader:chapter,revision,edits,hasCandidate:batches.some(batch=>batch.state==="candidate")})
  useDemoSpotlight(guide,true,()=>{})
  return null
}
function App(){
  const [target,setTarget]=useState(null)
  const [accepted,setAccepted]=useState(()=>JSON.parse(sessionStorage.getItem(scope+":accepted")??"[]"))
  const data=proposalData(zh,"time",accepted)
  const chapter=data.chapters[6]
  const edits=manuscript?point.edits:data.edits
  const content=manuscript?[replyData.opening(point.id,"med"),...edits.map((edit,i)=>accepted.includes(i)?edit.replacement:edit.quote)].join("\\r\\n\\r\\n"):chapter.body
  const region={
    id:manuscript?"rebuttal:B-2:response":"proposal:"+chapter.path,
    kind:manuscript?"rebuttal_entry":"proposal_section",
    title:manuscript?point.title:chapter.path,content,revision:"rev-"+accepted.join("-")
  }
  const workspace=demoWorkspace(manuscript?"manuscript":"proposal",workspaceId,data.title,manuscript?["paper.md"]:data.chapters.map(({path})=>path))
  const activeSource=workspace.source_versions[0]
  const annotations=useDemoAnnotations({
    workspaceId,scope,regions:[region],edits:{[region.id]:edits},zh,
    onPropose:async batch=>{window.calls.push({batch});return true},
    onApply:(id,indices)=>{
      window.calls.push({id,indices})
      const next=[...accepted,...indices]
      setAccepted(next)
      sessionStorage.setItem(scope+":accepted",JSON.stringify(next))
    }
  })
  const batches=window.copiedBatch?[window.copiedBatch]:annotations.batches
  return <PaperDataProvider snapshot={demoSnapshot(workspace,[region],{batches})}
    regions={annotations.regions} papers={{getWorkspace:async()=>workspace,
      getSourceFile:async({sourceVersionId,path})=>{
        if(sourceVersionId!==activeSource.id || path!==chapter.path || manuscript) unexpected()
        return {source_version_id:sourceVersionId,path,content}
      }}}>
    <button data-testid="open" onClick={()=>setTarget({region,key:(target?.key??0)+1})}>Open</button>
    <output data-testid="content">{content}</output>
    {!manuscript&&target&&<ChapterGuide chapter={chapter} revision={region.revision}
      accepted={accepted} edits={edits} batches={batches}/>}
    {manuscript?<PaperRegionProvider workspaceId={workspaceId}>
      <RebuttalAnnotations workspace={workspace} workspaceId={workspaceId} target={target}
        samplePassages={edits.map(({quote,note},index)=>({quote,note,label:"示例批注 "+(index+1)}))}
        onRequestAgent={unexpected} onAsk={question=>{window.calls.push({question});return true}} />
    </PaperRegionProvider>:target&&<ProposalFileDialog activeSource={activeSource}
       target={{workspaceId,path:chapter.path,versionId:activeSource.id,hash:activeSource.content_hash}}
       samplePassages={edits.map(({quote,note})=>({quote,instruction:note}))}
       onClose={()=>setTarget(null)} onOpenFile={unexpected} onRestoreFocus={()=>{}} onRequestAgent={unexpected}/>}
  </PaperDataProvider>
}
const router=createRouter({routeTree:createRootRoute({component:App}),history:createMemoryHistory({initialEntries:["/"]})})
createRoot(document.querySelector("main")).render(<StrictMode><RouterProvider router={router}/></StrictMode>)
`

// Serve only the self-contained fixture. The browser cannot contact an API or external host.
before(async () => {
  const entry = `${root}notes-fixture.tsx`
  const output = await build({
    root,
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: "error",
    resolve: { alias: { "@": `${root}src` } },
    plugins: [
      tailwindcss(),
      {
        name: "demo-notes-fixture",
        resolveId: (id) => (id === entry ? id : null),
        load: (id) => (id === entry ? fixture : null),
      },
    ],
    build: {
      target: "esnext",
      write: false,
      emptyOutDir: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      rollupOptions: { input: entry, output: { inlineDynamicImports: true } },
    },
  })
  assert.ok(!Array.isArray(output) && "output" in output)
  const script = output.output.find((item) => item.type === "chunk")
  const style = output.output.find(
    (item) => item.type === "asset" && item.fileName.endsWith(".css"),
  )
  assert.ok(script && style?.type === "asset")
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${style.source}</style></head><body><main></main>
    <script type="module">${script.code.replace(/<\/script>/gi, "<\\/script>")}</script></body></html>`
  server = createServer((request, response) => {
    if (request.url !== "/" || request.method !== "GET") {
      response.writeHead(404).end()
      return
    }
    response
      .writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; worker-src blob:",
      })
      .end(html)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  origin = `http://127.0.0.1:${address.port}/`
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
  })
})
after(async () => {
  await browser?.close()
  server?.close()
})

async function open(t: TestContext, manuscript = false, zh = manuscript) {
  const page = await browser.newPage({
    viewport: manuscript
      ? { width: 320, height: 650 }
      : { width: 1280, height: 880 },
    locale: zh ? "zh-CN" : "en-US",
    reducedMotion: "reduce",
  })
  const errors: string[] = []
  t.after(async () => {
    assert.deepEqual(
      await page.evaluate(() =>
        Object.keys(localStorage).filter((key) => key.includes("annotation")),
      ),
      [],
    )
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    if (
      /^https?:/.test(request.url()) &&
      !(request.url() === origin && request.isNavigationRequest())
    )
      errors.push(request.url())
  })
  page.setDefaultTimeout(5500)
  await page.goto(origin + (manuscript ? "#rebuttal" : ""))
  if (manuscript)
    await page.evaluate(() => document.documentElement.classList.add("dark"))
  await reopen(page)
  return page
}
async function reopen(page: Page) {
  await page.getByTestId("open").click()
  await expect(page.getByRole("dialog")).toHaveCount(1)
}
const calls = (page: Page) => page.evaluate(() => Reflect.get(window, "calls"))
async function select(container: Locator, quote: string) {
  const paragraph = container.locator("p").filter({ hasText: quote })
  await expect(paragraph).toBeVisible()
  await paragraph.scrollIntoViewIfNeeded()
  const selected = await paragraph.evaluate((element, text) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.textContent?.indexOf(text) ?? -1
      if (start < 0) continue
      const range = window.getSelection()!
      range.setBaseAndExtent(node, start, node, start + text.length)
      return range.toString()
    }
    return null
  }, quote)
  assert.equal(selected, quote)
}

async function openNotes(page: Page) {
  await page
    .getByTestId("proposal-file-dialog")
    .locator("button[aria-expanded=false]")
    .click()
  await expect(page.getByTestId("proposal-chapter-ai-panel")).toBeVisible()
}

async function returnToNotes(page: Page) {
  const panel = page.getByTestId("proposal-chapter-ai-panel")
  await panel.locator("header button").click()
  await expect(panel).toHaveCount(0)
  await openNotes(page)
}

test("Proposal guide finds the unfinished note after returning from reading", async (t) => {
  const page = await open(t)
  const { edits } = proposalData(false, "time", [])
  await page.locator('[data-sample-passage="0"]').click()
  await page
    .getByTestId("proposal-chapter-ai-panel")
    .locator("header button")
    .click()
  await select(page.getByTestId("proposal-chapter-reading"), edits[1].quote)
  await page.getByTestId("proposal-chapter-selection-action").click()
  const unfinished = page
    .locator("[data-annotation-id]")
    .filter({ hasText: edits[1].quote })
  const instruction = unfinished.getByTestId("proposal-annotation-instruction")
  await expect(instruction).toHaveAttribute("data-demo-highlight", "")
  await returnToNotes(page)
  const expand = unfinished.locator("button[aria-expanded=false]")
  await expect(expand).toHaveAttribute("data-demo-highlight", "")
  await expand.click()
  await expect(instruction).toHaveAttribute("data-demo-highlight", "")
  await instruction.fill(edits[1].note)
  await expect(page.getByTestId("proposal-annotation-submit")).toHaveAttribute(
    "data-demo-highlight",
    "",
  )
  assert.deepEqual(await calls(page), [])
})

test("Proposal keeps an empty selection separate from a later batch for the same notes", async (t) => {
  const page = await open(t)
  await page.setViewportSize({ width: 320, height: 650 })
  for (const index of [0, 1]) {
    await page.locator(`[data-sample-passage="${index}"]`).click()
  }
  const submit = page.getByTestId("proposal-annotation-submit")
  await submit.click()
  const batches = page.locator("[data-annotation-batch-id]")
  const first = batches.nth(0)
  const second = batches.nth(1)
  for (const index of [0, 1]) {
    await first.getByRole("checkbox").nth(index).uncheck()
    await page
      .locator("[data-annotation-id]")
      .getByRole("checkbox")
      .nth(index)
      .check()
  }
  await submit.click()
  await expect(batches).toHaveCount(2)
  await returnToNotes(page)
  for (const index of [0, 1]) {
    await expect(first.getByRole("checkbox").nth(index)).not.toBeChecked()
    await expect(second.getByRole("checkbox").nth(index)).toBeChecked()
  }
  await expect(first.getByTestId("proposal-annotation-apply")).toBeDisabled()
  await second.getByRole("button", { name: "Reject suggestion" }).click()
  await expect(page.getByTestId("proposal-annotation-apply")).toHaveCount(1)
  await expect(first.getByTestId("proposal-annotation-apply")).toBeDisabled()
  const requests = await calls(page)
  assert.equal(requests.length, 2)

  // The same immutable batch in a different workspace must start fully selected.
  await page.addInitScript((batch) => {
    Reflect.set(window, "copiedBatch", batch)
  }, requests[0].batch)
  await page.reload()
  await reopen(page)
  await openNotes(page)
  await expect(first).toHaveAttribute(
    "data-annotation-batch-id",
    requests[0].batch.id,
  )
  await expect(first.getByRole("checkbox").nth(0)).toBeChecked()
  await expect(first.getByRole("checkbox").nth(1)).toBeChecked()
  assert.deepEqual(await calls(page), [])
})

test("ProposalFileDialog combines a rendered selection with a sample, restores the candidate and applies only the checked passage", async (t) => {
  const page = await open(t)
  const {
    edits: [first, second],
    chapters,
  } = proposalData(false, "time", [])
  const chapter = chapters[6]
  const reading = page.getByTestId("proposal-chapter-reading")
  await select(reading, first.quote)
  await page.getByTestId("proposal-chapter-selection-action").click()
  const panel = page.getByTestId("proposal-chapter-ai-panel")
  await panel.getByTestId("proposal-annotation-instruction").fill(first.note)
  await page.locator('[data-sample-passage="1"]').click()
  await expect(
    panel.getByTestId("proposal-annotation-instruction"),
  ).toHaveValue(second.note)
  await expect(panel.locator("[data-annotation-id]")).toHaveCount(2)
  assert.deepEqual(await calls(page), [])
  await page.getByTestId("proposal-annotation-submit").click()
  const checkboxes = panel
    .locator("[data-annotation-candidate-id]")
    .getByRole("checkbox")
  await expect(checkboxes).toHaveCount(2)
  const [{ batch }] = await calls(page)
  assert.equal(batch.state, "candidate")
  assert.deepEqual(
    batch.items.map(
      (item: { replacement_text: string }) => item.replacement_text,
    ),
    [first.replacement, second.replacement],
  )
  assert.equal(await page.getByTestId("content").textContent(), chapter.body)
  await page.reload()
  await reopen(page)
  await select(reading, first.quote)
  await page.getByTestId("proposal-chapter-selection-action").click()
  await expect(checkboxes.nth(0)).toBeChecked()
  await expect(checkboxes.nth(1)).toBeChecked()
  assert.deepEqual(await calls(page), [])
  await checkboxes.nth(1).click()
  await expect(checkboxes.nth(1)).not.toBeChecked()
  await returnToNotes(page)
  await expect(checkboxes.nth(0)).toBeChecked()
  await expect(checkboxes.nth(1)).not.toBeChecked()
  await page.reload()
  await reopen(page)
  await openNotes(page)
  await expect(checkboxes.nth(0)).toBeChecked()
  await expect(checkboxes.nth(1)).not.toBeChecked()
  assert.deepEqual(await calls(page), [])
  await page.getByTestId("proposal-annotation-apply").click()
  await expect(panel.locator("[data-annotation-id]")).toHaveCount(1)
  await expect(panel.locator("[data-annotation-id]")).toContainText(
    second.quote,
  )
  assert.deepEqual(await calls(page), [
    { id: `proposal:${chapter.path}`, indices: [0] },
  ])
  assert.equal(
    await page.getByTestId("content").textContent(),
    chapter.body.replace(first.quote, first.replacement),
  )
  await expect(reading).toContainText(first.replacement)
  await expect(reading).toContainText(second.quote)
})

test("RebuttalAnnotations saves both comments through advice-only discussion and applies one explicitly selected response change", async (t) => {
  const page = await open(t, true)
  const {
    edits: [first, second],
  } = rebuttalData(true).points.find((point) => point.id === "B.2")!
  const content = page.getByTestId("content")
  const original = (await content.textContent())!
  await select(page.getByTestId("discussion-preview"), first.quote)
  await expect(page.getByTestId("discussion-quote")).toHaveText(first.quote)
  await page.getByTestId("discussion-comment").fill(first.note)
  await page.getByTestId("discussion-add").click()
  await page.locator('[data-sample-passage="1"]').click()
  await expect(page.getByTestId("discussion-comment")).toHaveValue(second.note)
  await page.getByTestId("discussion-add").click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(2)
  await page.getByTestId("discussion-question").fill("请先解释这两点。")
  await page.getByTestId("discussion-send").click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  const advice = await calls(page)
  assert.equal(advice.length, 1)
  for (const phrase of [first.note, second.note, "请先解释这两点。"])
    assert.ok(advice[0].question.includes(phrase))
  assert.equal(await content.textContent(), original)
  await page.reload()
  await reopen(page)
  await expect(page.getByTestId("discussion-item")).toHaveCount(2)
  await page.getByTestId("discussion-change").click()
  await page.getByTestId("rebuttal-notes-preview").click()
  assert.deepEqual(await calls(page), [])
  await page.getByTestId("rebuttal-notes-send").click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  const [{ batch }] = await calls(page)
  assert.equal(batch.state, "candidate")
  assert.equal(batch.items[1].selection.start, original.indexOf(second.quote))
  await reopen(page)
  await page.locator("[data-annotation-batch-id]").click()
  const choices = page
    .getByTestId("rebuttal-notes-candidate")
    .getByRole("checkbox")
  await expect(choices).toHaveCount(2)
  await expect(choices.nth(0)).not.toBeChecked()
  await expect(choices.nth(1)).not.toBeChecked()
  await expect(page.getByTestId("rebuttal-notes-apply")).toBeDisabled()
  await choices.nth(1).check()
  assert.equal(await content.textContent(), original)
  await page.getByTestId("rebuttal-notes-apply").click()
  await expect(content).toContainText(second.replacement)
  assert.equal(
    await content.textContent(),
    original.replace(second.quote, second.replacement),
  )
  assert.deepEqual(await calls(page), [
    { batch },
    { id: "rebuttal:B-2:response", indices: [1] },
  ])
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.reload()
  await reopen(page)
  await expect(page.getByTestId("discussion-item")).toHaveCount(1)
  await expect(page.getByTestId("discussion-item")).toContainText(first.note)
  assert.deepEqual(await calls(page), [])
})

for (const manuscript of [false, true]) {
  for (const zh of [false, true]) {
    test(`${manuscript ? "Reply" : "Chapter"} keeps a draft when a fragment cannot be changed independently (${zh ? "zh" : "en"})`, async (t) => {
      const page = await open(t, manuscript, zh)
      const comment = zh ? "请解释这个片段。" : "Explain this phrase."
      const original = await page.getByTestId("content").textContent()
      if (manuscript) {
        await select(page.getByTestId("discussion-preview"), "12.5%")
        await page.getByTestId("discussion-comment").fill(comment)
        await page.getByTestId("discussion-add").click()
        await page.getByTestId("discussion-change").click()
        await page.getByTestId("rebuttal-notes-preview").click()
        await page.getByTestId("rebuttal-notes-send").click()
      } else {
        await select(
          page.getByTestId("proposal-chapter-reading"),
          zh ? "最近可行插入法" : "nearest feasible insertion",
        )
        await page.getByTestId("proposal-chapter-selection-action").click()
        await page.getByTestId("proposal-annotation-instruction").fill(comment)
        await page.getByTestId("proposal-annotation-submit").click()
      }
      const alert = page.getByRole("alert")
      await expect(alert).toBeVisible()
      await expect(alert).toHaveText(
        zh
          ? "此演示只支持示例片段。请选择完整的示例句子（含标点）并添加批注。"
          : "This demo only edits sample passages. Select a complete sample sentence, including punctuation, and add a comment.",
      )
      await expect(alert).toBeInViewport({ ratio: 0.99 })
      if (process.env.DEMO_NOTES_SHOTS) {
        const name = `${manuscript ? "reply" : "chapter"}-${zh ? "zh" : "en"}`
        await page.screenshot({
          path: `${process.env.DEMO_NOTES_SHOTS}/${name}.png`,
        })
      }
      await expect(page.locator("[data-annotation-batch-id]")).toHaveCount(0)
      if (manuscript)
        await expect(page.getByTestId("rebuttal-notes-item")).toContainText(
          comment,
        )
      else
        await expect(
          page.getByTestId("proposal-annotation-instruction"),
        ).toHaveValue(comment)
      assert.equal(await page.getByTestId("content").textContent(), original)
      assert.deepEqual(await calls(page), [])
    })
  }
}
