import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

import type {
  PaperAnnotationBatch,
  PaperAnnotationBatchCreate,
  PaperRegion,
} from "../src/client/types.gen.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const prefix = "/api/v1/llm4ad/papers/workspaces/synthetic"
const responses: PaperRegion[] = [
  {
    id: "rebuttal:a:response",
    kind: "rebuttal_entry",
    title: "Graph split",
    revision: "v1",
    review_id: "first",
    content: "😀 repeated\r\n\r\nSecond 😀 repeated\r\nThird line.",
  },
  {
    id: "rebuttal:b:response",
    kind: "rebuttal_entry",
    title: "Protocol",
    revision: "v1",
    review_id: "second",
    content: "Another response.",
  },
  {
    id: "rebuttal:global:response",
    kind: "rebuttal_global",
    title: "Global response",
    revision: "v1",
    content: "Shared response.",
  },
  {
    id: "rebuttal:a:title",
    kind: "rebuttal_entry",
    title: "Graph split",
    revision: "v1",
    content: "Graph split",
  },
  {
    id: "review:first",
    kind: "review_original",
    title: "Report",
    revision: "v1",
    content: "Review begins. How are the graphs split? More text.",
  },
]
const workspace = {
  id: "synthetic",
  mode: "manuscript",
  active_source_version_id: "v1",
  reviews: ["first", "second"].map((id, index) => ({
    id,
    reviewer_label: `Reviewer ${index + 1}`,
    source_version_id: "v1",
  })),
  rebuttal_entries: responses.slice(0, 2).map((region) => ({
    id: region.id.split(":")[1],
    response: region.content,
    title: region.title,
    reviewer_id: region.review_id,
    concern_ids: ["one"],
  })),
  rebuttal_context: {
    analysis: {
      concerns: [
        {
          id: "one",
          reviewer_id: "first",
          concern: "How are the graphs split?",
        },
      ],
    },
  },
}

let browser: Browser
let server: ViteDevServer
let origin: string
let cache: string

before(async () => {
  cache = await mkdtemp(join(tmpdir(), "rebuttal-notes-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from "react"
    import {createRoot} from "react-dom/client"
    import {QueryClient,QueryClientProvider} from "@tanstack/react-query"
    import {OpenAPI} from "@/client"
    import {PaperRegionProvider} from "@/components/Paper/PaperRegionWorkbench"
    import {ProposalPaneReadability} from "@/components/Paper/ProposalPaneReadability"
    import RebuttalAnnotations from "@/components/Paper/RebuttalAnnotations"
    import i18n from "@/i18n"
    import "@/index.css"
    OpenAPI.BASE=location.origin
    OpenAPI.TOKEN="fixture"
    await i18n.changeLanguage(location.search.includes("zh")?"zh":"en")
    window.queued=[]
    window.asked=[]
    const query=new QueryClient({defaultOptions:{queries:{retryDelay:10}}})
    const responses=${JSON.stringify(responses)}
    const base=${JSON.stringify(workspace)}
    window.refresh=()=>query.invalidateQueries()
    function App(){
      const onAnnotate=region=>setTarget(prev=>({region,key:(prev?.key??0)+1}))
      const [target,setTarget]=useState(null)
      const [version,setVersion]=useState("v1")
      return <PaperRegionProvider workspaceId="synthetic"><ProposalPaneReadability>
        <main data-testid="reader" style={{height:200,overflow:"auto",width:"100%",maxWidth:500}}>
          <div style={{height:260}}/>
          <textarea aria-label="Chat draft" defaultValue="Keep this draft"/>
          {responses.map((region,i)=><button key={i} data-testid={"open-"+i} onClick={()=>onAnnotate(region)}>Open {i}</button>)}
          <button onClick={()=>setVersion(v=>v==="v1"?"v2":"v1")}>Switch</button>
        </main>
        <footer style={{display:"flex",justifyContent:"space-between"}}>
          <RebuttalAnnotations workspaceId="synthetic" workspace={{...base,active_source_version_id:version}} target={target && {...target}} onAsk={prompt=>{window.asked.push(prompt);return true}} renderReplyActions={region=><button data-testid="check-slot">{region.id}</button>} onRequestAgent={r=>window.queued.push(r)}/>
          <button>Full text</button>
        </footer>
      </ProposalPaneReadability></PaperRegionProvider>
    }
    createRoot(document.getElementById("root")).render(<QueryClientProvider client={query}><App/></QueryClientProvider>)
  `,
    "fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir: cache,
    envFile: false,
    optimizeDeps: {
      noDiscovery: true,
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-i18next",
        "@tanstack/react-query",
        "axios",
        "radix-ui",
        "react-markdown",
        "remark-gfm",
        "remark-math",
        "katex",
        "micromark-util-decode-string",
        "i18next",
        "lucide-react",
      ],
    },
    resolve: { alias: { "@": `${root}/src` } },
    plugins: [
      tailwindcss(),
      {
        name: "isolated-rebuttal-notes",
        resolveId: (id) =>
          id === "/notes-fixture.tsx" ? "\0notes" : undefined,
        load: (id) => (id === "\0notes" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/notes", (_req, res) => {
            res.setHeader("content-type", "text/html")
            res.end(
              '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/notes-fixture.tsx"></script></body></html>',
            )
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  })
  await server.listen()
  origin = server.resolvedUrls!.local[0].replace(/\/$/, "")
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
  })
})

after(async () => {
  await browser?.close()
  await server?.close()
  if (cache) await rm(cache, { recursive: true, force: true })
})

function data() {
  return {
    regions: structuredClone(responses),
    batches: [] as PaperAnnotationBatch[],
    requests: [],
    created: [] as PaperAnnotationBatchCreate[],
    applied: [] as string[][],
    rejected: [] as string[],
    applyConflict: false,
    failGet: false,
    failCreate: false,
    errors: [] as string[],
  }
}

function candidate(state: ReturnType<typeof data>) {
  const batch: PaperAnnotationBatch = {
    id: "batch",
    prompt: "existing",
    instruction: "",
    created_at: "2026-01-01T00:00:00Z",
    state: "candidate",
    items: ["😀 repeated", "Third line."].map((text) => {
      const region = state.regions[0]
      const start = region.content.indexOf(text)
      return {
        id: crypto.randomUUID(),
        region_id: region.id,
        title: region.title,
        base_revision: region.revision,
        selection: { start, end: start + text.length, original_text: text },
        original_text: text,
        instruction: `Review ${text}`,
        replacement_text: `Candidate for ${text}`,
      }
    }),
  }
  state.batches.push(batch)
  return batch
}

async function fixture(t: TestContext, state = data(), mobile = false) {
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 320, height: 640 }
      : { width: 1280, height: 860 },
    reducedMotion: "reduce",
    serviceWorkers: "block",
  })
  t.after(async () => {
    await page.close()
    assert.deepEqual(state.errors, [])
  })
  page.setDefaultTimeout(6500)
  page.on("pageerror", (err) => state.errors.push(err.message))
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin === origin && !url.pathname.startsWith("/api/"))
      return route.continue()
    const path = url.pathname.slice(prefix.length)
    if (
      url.origin === origin &&
      url.pathname.startsWith(prefix) &&
      request.method() === "GET" &&
      path === "/regions"
    ) {
      return route.fulfill({
        status: state.failGet ? 503 : 200,
        json: { regions: state.regions, batches: state.batches, requests: [] },
      })
    }
    if (
      url.origin === origin &&
      request.method() === "POST" &&
      path.startsWith("/annotation-batches")
    ) {
      if (path === "/annotation-batches") {
        const body: PaperAnnotationBatchCreate = request.postDataJSON()
        state.created.push(body)
        if (state.failCreate)
          return route.fulfill({ status: 503, json: { detail: "unavailable" } })
        const batch: PaperAnnotationBatch = {
          id: "new",
          state: "queued",
          created_at: "2026-01-01T00:00:00Z",
          prompt: "one immutable request",
          instruction: body.instruction ?? "",
          items: body.items.map((item) => {
            const region = state.regions.find(
              (region) => region.id === item.region_id,
            )!
            return {
              ...item,
              title: region.title,
              original_text: item.selection?.original_text ?? region.content,
            }
          }),
        }
        const parent = state.batches.find(
          (value) => value.id === body.parent_batch_id,
        )
        if (parent) parent.state = "stale"
        state.batches.push(batch)
        return route.fulfill({ json: batch })
      }
      const batch = state.batches.find(
        (batch) => batch.id === path.split("/")[2],
      )
      if (batch && path.endsWith("/apply")) {
        state.applied.push(request.postDataJSON().annotation_ids)
        if (state.applyConflict) {
          state.regions[0].revision = "newer"
          return route.fulfill({ status: 409, json: { detail: "changed" } })
        }
        batch.state = "applied"
        state.regions[0].revision = "after"
        state.regions[0].content =
          "An edited answer.\n\nSecond 😀 repeated\nThird line."
        batch.applied_annotation_ids = request.postDataJSON().annotation_ids
        return route.fulfill({ json: batch })
      }
      if (batch && path.endsWith("/reject")) {
        state.rejected.push(batch.id)
        batch.state = "rejected"
        return route.fulfill({ json: batch })
      }
    }
    state.errors.push(`${request.method()} ${url.pathname}`)
    return route.abort()
  })
  await page.goto(`${origin}/notes${mobile ? "?zh" : ""}`, {
    waitUntil: "networkidle",
  })
  await expect(page.getByTestId("open-0")).toBeVisible()
  await expect(page.getByTestId("rebuttal-notes")).toHaveCount(0)
  return {
    state,
    page,
    id: (name: string) => page.getByTestId(`rebuttal-notes-${name}`),
    button: page.getByTestId("open-0"),
  }
}
async function screenshot(page: Page, name: string) {
  if (process.env.REBUTTAL_NOTES_SHOTS)
    await page.screenshot({
      path: join(
        process.env.REBUTTAL_NOTES_SHOTS,
        `rebuttal-notes-${name}.png`,
      ),
    })
}

async function queued(page: Page) {
  return page.evaluate(() => Reflect.get(window, "queued"))
}

async function addRaw(page: Page, word: string, note: string) {
  await page.getByTestId("discussion-raw").click()
  const field = page.getByTestId("discussion-source")
  await field.focus()
  await field.evaluate((el: HTMLTextAreaElement, word) => {
    const offset = el.value.lastIndexOf(word)
    el.setSelectionRange(offset, offset + word.length)
  }, word)
  await expect(page.getByTestId("discussion-quote")).toHaveText(word)
  await page.getByTestId("discussion-comment").fill(note)
  await page.getByTestId("discussion-add").click()
}

test("rendered and raw selections send once as discussion and reuse the identical saved ranges for guarded retry", async (t) => {
  const { page, state, id, button } = await fixture(t)
  await button.click()
  await expect(page.locator(".rd-question blockquote")).toHaveText(
    "How are the graphs split?",
  )
  await expect(page.getByTestId("check-slot")).toHaveText(responses[0].id)
  await page
    .locator('[data-testid="discussion-preview"] p')
    .first()
    .evaluate((el) => {
      const text = el.querySelector("span")!.firstChild!
      window
        .getSelection()!
        .setBaseAndExtent(text, 0, text, text.textContent!.length)
    })
  await expect(page.getByTestId("discussion-quote")).toHaveText("😀 repeated")
  await page.getByTestId("discussion-comment").fill("First issue")
  await page.getByTestId("discussion-add").click()
  await expect(page.locator('.rd-marks mark[data-number="1"]')).toHaveCount(1)
  await addRaw(page, "repeated\nThird line.", "Explain the split")
  await expect(page.getByTestId("discussion-item")).toHaveCount(2)
  await page.getByTestId("discussion-rendered").click()
  await expect(page.locator(".rd-marks mark[data-number]")).toHaveCount(2)
  await page.getByTestId("discussion-question").fill("Any limitations?")
  await screenshot(page, "integrated")
  await page.getByTestId("discussion-send").click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  const asked = await page.evaluate(() => Reflect.get(window, "asked"))
  assert.equal(asked.length, 1)
  for (const part of [
    "How are the graphs split?",
    responses[0].id,
    "v1",
    "First issue",
    "Explain the split",
    "Any limitations?",
    "repeated\r\nThird line.",
  ])
    assert.ok(asked[0].includes(part), part)
  assert.ok(!asked[0].includes("Another response"))
  assert.equal(state.created.length, 0)
  await page.getByTestId("open-1").click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(0)
  await addRaw(page, "Another", "Sibling only")
  await page.keyboard.press("Escape")
  await page.reload({ waitUntil: "networkidle" })
  await button.click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(2)
  await page.getByTestId("discussion-change").click()
  await expect(id("item")).toHaveCount(2)
  await id("item").first().getByRole("button", { name: "Edit note" }).click()
  await id("instruction").fill("Clarify the split")
  await id("save").click()
  await id("guidance").fill("Brief, please")
  await id("preview").click()
  assert.equal(state.created.length, 0)
  state.failCreate = true
  await id("send").click()
  await expect(page.getByRole("alert")).toContainText("could not be confirmed")
  assert.deepEqual(await queued(page), [])
  state.failCreate = false
  await id("send").dblclick()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  assert.equal(state.created.length, 2)
  assert.deepEqual(state.created[0], state.created[1])
  const [a, b] = state.created[1].items
  assert.equal(state.created[1].instruction, "Brief, please")
  assert.equal(a.instruction, "Clarify the split")
  assert.deepEqual(a.selection, {
    start: 0,
    end: "😀 repeated".length,
    original_text: "😀 repeated",
  })
  assert.deepEqual(b.selection, {
    start: responses[0].content.lastIndexOf("repeated"),
    end: responses[0].content.length,
    original_text: "repeated\r\nThird line.",
  })
  assert.deepEqual(
    state.created[1].items.map((item) => item.region_id),
    [responses[0].id, responses[0].id],
  )
  assert.deepEqual(await queued(page), [
    { id: "new", kind: "annotation_batch", prompt: "one immutable request" },
  ])
  await expect(page.getByRole("textbox", { name: "Chat draft" })).toHaveValue(
    "Keep this draft",
  )
  await page.getByTestId("open-1").click()
  await expect(page.getByTestId("discussion-item")).toContainText(
    "Sibling only",
  )
  await expect(page.locator("[data-annotation-batch-id]")).toHaveCount(0)
})

async function openCandidate(page: Page) {
  await page.getByTestId("open-0").click()
  await page.locator('[data-annotation-batch-id="batch"]').click()
}

test("explicit partial approval leaves the other passage stale and requires exact reselection", async (t) => {
  const state = data()
  const batch = candidate(state)
  const { page, id, button } = await fixture(t, state)
  await openCandidate(page)
  await expect(id("candidate")).toHaveCount(2)
  await expect(id("apply")).toBeDisabled()
  await id("candidate").first().getByRole("checkbox").check()
  await screenshot(page, "suggestions")
  await id("apply").click()
  await expect(id("item")).toHaveCount(1)
  assert.deepEqual(state.applied, [[batch.items[0].id]])
  await expect(id("item")).toContainText("Review Third line.")
  await expect(id("preview")).toBeDisabled()
  await id("item").getByRole("button", { name: "Select again" }).click()
  await expect(id("instruction")).toHaveValue("Review Third line.")
  await expect(id("save")).toBeDisabled()
  await id("paragraph").nth(1).check()
  await id("save").click()
  await expect(id("preview")).toBeEnabled()
  await page.reload({ waitUntil: "networkidle" })
  await button.click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(1)
  await expect(page.getByTestId("discussion-item")).toContainText("Second 😀")
  assert.deepEqual(await queued(page), [])
})

test("409 cannot retry automatically or approve an obsolete occurrence", async (t) => {
  const state = data()
  const batch = candidate(state)
  const { page, id } = await fixture(t, state)
  await openCandidate(page)
  await id("candidate").first().getByRole("checkbox").check()
  state.applyConflict = true
  await id("apply").click()
  await expect(page.getByRole("alert")).toContainText("changed")
  await expect(id("candidate").first().getByRole("checkbox")).toBeDisabled()
  await expect(id("candidate").first().getByRole("checkbox")).not.toBeChecked()
  await expect(id("apply")).toBeDisabled()
  assert.deepEqual(state.applied, [[batch.items[0].id]])
  assert.deepEqual(await queued(page), [])
})
test("follow-up keeps unselected notes and requires an explicit second preview and send", async (t) => {
  const state = data()
  const batch = candidate(state)
  const { page, id, button } = await fixture(t, state)
  await openCandidate(page)
  await id("candidate").first().getByRole("checkbox").check()
  await id("follow-up").click()
  await expect(id("item")).toHaveCount(2)
  await expect(id("item").first().getByRole("checkbox")).toBeChecked()
  await expect(id("item").last().getByRole("checkbox")).not.toBeChecked()
  await id("guidance").fill("Refine the first answer")
  await id("preview").click()
  await expect(id("item")).toHaveCount(1)
  assert.deepEqual(
    [state.created, state.rejected, await queued(page)],
    [[], [], []],
  )
  await id("send").click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  assert.equal(state.created[0].parent_batch_id, batch.id)
  assert.equal(state.created[0].items.length, 1)
  assert.equal(state.created[0].items[0].id, batch.items[0].id)
  assert.equal((await queued(page)).length, 1)
  await button.click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(1)
  await expect(page.getByTestId("discussion-item")).toContainText("Third line.")
})

test("reject restores notes without modifying the paper or starting a turn", async (t) => {
  const state = data()
  const batch = candidate(state)
  const { page, id } = await fixture(t, state)
  await openCandidate(page)
  await id("reject").click()
  await expect(id("item")).toHaveCount(2)
  assert.deepEqual(state.rejected, [batch.id])
  assert.deepEqual(
    [state.applied, state.created, await queued(page)],
    [[], [], []],
  )
  await expect(
    page.getByRole("textbox", { name: "Shared instruction" }),
  ).toBeVisible()
  await page.getByText(/Previous batches/).click()
  await page.locator('[data-annotation-batch-id="batch"]').click()
  await expect(id("apply")).toHaveCount(0)
  await page.getByRole("button", { name: "Return to notes" }).click()
  await expect(id("item")).toHaveCount(2)
})

test("mobile dialog preserves reader, keyboard selection, overlap protection and source isolation", async (t) => {
  const { page, id, button, state } = await fixture(t, data(), true)
  const reader = page.getByTestId("reader")
  const geometry = () =>
    reader.evaluate((node) => [node.clientWidth, node.scrollTop])
  await button.focus()
  const before = await geometry()
  await button.press("Enter")
  await expect(page.getByRole("dialog")).toHaveAccessibleName(/Graph split/)
  assert.deepEqual(await geometry(), before)
  const fit = async () => {
    const sizes = await page.getByRole("dialog").evaluate((node) => {
      const rect = node.getBoundingClientRect()
      const body = node.querySelector(".rebuttal-notes-body,.rd-body")!
      return [
        rect.left,
        rect.right,
        rect.top,
        rect.bottom,
        body.scrollWidth - body.clientWidth,
      ]
    })
    assert.ok(
      sizes[0] >= -1 &&
        sizes[1] <= 321 &&
        sizes[2] >= -1 &&
        sizes[3] <= 641 &&
        sizes[4] <= 1,
      JSON.stringify(sizes),
    )
  }
  await fit()
  await page.getByTestId("discussion-raw").click()
  const source = page.getByTestId("discussion-source")
  await source.press("Control+End")
  await source.press("Shift+Home")
  await expect(page.getByTestId("discussion-quote")).toHaveText("Third line.")
  await page.getByTestId("discussion-comment").fill("只修改最后一行")
  await page.getByTestId("discussion-add").click()
  await screenshot(page, "mobile")
  await page.getByTestId("discussion-change").click()
  await page.getByRole("button", { name: "选择回复段落" }).click()
  await id("paragraph").first().check()
  await id("paragraph").nth(1).check()
  await id("instruction").fill("先说明划分方法")
  await id("save").click()
  await fit()
  await expect(id("item")).toHaveCount(3)
  await expect(id("preview")).toBeDisabled()
  await id("item").last().getByRole("checkbox").uncheck()
  await expect(id("preview")).toBeEnabled()
  await screenshot(page, "mobile-list")
  await page.keyboard.press("Escape")
  await expect(button).toBeFocused()
  assert.deepEqual(await geometry(), before)
  await page.getByRole("button", { name: "Switch" }).click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await button.click()
  await expect(page.getByTestId("rebuttal-selection")).toBeVisible()
  await expect(page.getByTestId("discussion-item")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Switch" }).click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await button.click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(3)
  assert.equal(state.created.length, 0)
})

test("load failure, retry, excluded fields and a changed open response keep the note intact", async (t) => {
  const state = data()
  state.failGet = true
  const { page, button } = await fixture(t, state)
  await button.click()
  await expect(page.getByText(/could not be loaded/)).toBeVisible()
  state.failGet = false
  await page.getByRole("button", { name: "Retry" }).click()
  await expect(page.getByRole("alert")).toHaveCount(0)
  await page.keyboard.press("Escape")
  for (const index of [2, 3, 4]) {
    await page.getByTestId(`open-${index}`).click()
    await expect(page.getByRole("dialog")).toHaveCount(0)
  }
  await page.getByTestId("open-1").click()
  await addRaw(page, "Another", "Retain this note")
  state.regions[1].revision = "new"
  state.regions[1].content = "Changed response"
  await page.getByTestId("discussion-send").click()
  await expect(page.getByTestId("discussion-send")).toBeDisabled()
  await expect(page.getByTestId("discussion-item")).toContainText(
    "Retain this note",
  )
  await page.getByRole("button", { name: "Read current version" }).click()
  await expect(page.getByTestId("discussion-preview")).toContainText(
    "Changed response",
  )
  await page.getByRole("button", { name: "Edit comment 1" }).click()
  await expect(page.getByTestId("discussion-comment")).toHaveValue(
    "Retain this note",
  )
  await expect(page.getByTestId("discussion-add")).toBeDisabled()
  assert.deepEqual(
    [
      state.created,
      await queued(page),
      await page.evaluate(() => Reflect.get(window, "asked")),
    ],
    [[], [], []],
  )
})

test("an older mixed candidate hides sibling content and returns leftovers to their own replies", async (t) => {
  const state = data()
  const batch = candidate(state)
  const sibling = responses[1]
  batch.instruction = "legacy combined directions"
  batch.items.push({
    id: crypto.randomUUID(),
    region_id: sibling.id,
    title: sibling.title,
    base_revision: sibling.revision,
    original_text: sibling.content,
    instruction: "Sibling-only instruction",
    replacement_text: "Sibling suggestion",
  })
  const { page, id } = await fixture(t, state)
  await openCandidate(page)
  await expect(id("candidate")).toHaveCount(2)
  await expect(page.getByRole("dialog")).not.toContainText("Sibling")
  await expect(page.getByRole("dialog")).not.toContainText(
    "legacy combined directions",
  )
  await id("candidate").first().getByRole("checkbox").check()
  await id("apply").click()
  await expect(id("item")).toHaveCount(1)
  await expect(id("item")).not.toContainText("Sibling")
  assert.deepEqual(state.applied, [[batch.items[0].id]])
  await page.keyboard.press("Escape")
  await page.getByTestId("open-1").click()
  await expect(page.getByTestId("discussion-item")).toHaveCount(1)
  await expect(page.getByTestId("discussion-item")).toContainText(
    "Sibling-only instruction",
  )
})

test("assistant summaries are never passed off as quotes, direct questions send without notes", async (t) => {
  const state = data()
  state.regions[4].content = "Reviewer wording differs"
  const { page, button } = await fixture(t, state)
  await button.click()
  await expect(page.locator(".rd-question")).toContainText("Assistant summary")
  await expect(page.locator(".rd-question blockquote")).toHaveCount(0)
  await page.getByTestId("discussion-question").fill("Is this supported?")
  await page.getByTestId("discussion-send").click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  const asked = await page.evaluate(() => Reflect.get(window, "asked"))
  assert.equal(asked.length, 1)
  assert.ok(asked[0].includes("Is this supported?"))
  assert.ok(!asked[0].includes("How are the graphs split?"))
  assert.equal(state.created.length, 0)
})
