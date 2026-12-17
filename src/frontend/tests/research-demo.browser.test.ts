import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
import { createServer, type ViteDevServer } from "vite"
import {
  proposalData,
  proposalPdf,
} from "../src/components/ResearchDemo/proposalData.ts"
import { rebuttalData } from "../src/components/ResearchDemo/rebuttalData.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

const entry = `
  import { createElement, StrictMode } from "react"
  import { createRoot } from "react-dom/client"
  import { createRootRoute, createRouter, createMemoryHistory, RouterProvider } from "@tanstack/react-router"
  import "@/index.css"
  import "@/i18n"
  const params = new URLSearchParams(location.search)
  const { default: Demo } = params.has("proposal")
    ? await import("@/components/ResearchDemo/ProposalDemo")
    : await import("@/components/ResearchDemo/RebuttalDemo")
  const props = { results: params.has("results"), userKey: "reader" }
  const router = createRouter({
    routeTree: createRootRoute({component: () => createElement(Demo, props)}),
    history: createMemoryHistory({initialEntries:["/"]}),
  })
  createRoot(document.getElementById("root")).render(
    createElement(StrictMode, null, createElement(RouterProvider, {router}))
  )
`

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-research-demo-"))
  server = await createServer({
    root,
    cacheDir,
    configFile: false,
    envFile: false,
    resolve: { alias: { "@": join(root, "src") } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
        @tanstack/react-query @tanstack/react-router @tanstack/react-virtual @shadcn/react/questionnaire @xyflow/react react-resizable-panels
        i18next react-i18next zod radix-ui lucide-react class-variance-authority
        clsx tailwind-merge react-markdown remark-gfm remark-math rehype-highlight
        rehype-katex katex mermaid sonner next-themes axios form-data @monaco-editor/react`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "research-demo-fixture",
        resolveId: (id) =>
          id === "/exercise.js" ? "\0exercise.js" : undefined,
        load: (id) => (id === "\0exercise.js" ? entry : undefined),
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  })
  await server.listen()
  origin = new URL(server.resolvedUrls!.local[0]).origin
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
  })
})

after(async () => {
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function exercise(
  t: TestContext,
  kind: "proposal" | "rebuttal",
  mobile = false,
) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 840 },
    hasTouch: mobile,
    isMobile: mobile,
    locale: mobile ? "zh-CN" : "en-US",
    colorScheme: mobile ? "dark" : "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  })
  const unexpected: string[] = []
  t.after(async () => {
    await context.close()
    assert.deepEqual(unexpected, [], "unexpected service calls or page errors")
  })
  context.on("weberror", (error) => unexpected.push(error.error().message))
  // Accept only Vite's style client locally, without opening a real socket.
  const vite = `ws://${new URL(origin).host}/?token=${server.config.webSocketToken}`
  await context.routeWebSocket(/.*/, (socket) => {
    if (socket.url() === vite) return
    unexpected.push(socket.url())
    return socket.close()
  })
  await context.route("**/*", (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === origin && req.method() === "GET") {
      if (url.pathname === "/exercise" && req.resourceType() === "document")
        return route.fulfill({
          contentType: "text/html",
          body: `<!DOCTYPE html><html class="${mobile ? "dark" : ""}">
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <main id="root" style="height:100dvh;display:flex;flex-direction:column"></main>
            <script type="module" src="/exercise.js"></script></html>`,
        })
      if (/^\/demo\/proposal\/[\w.-]+\.(?:pdf|webp)$/.test(url.pathname))
        return route.continue()
      if (
        /^\/(?:exercise\.js$|@(?:id|fs|vite)\/|src\/|node_modules\/|assets\/)/.test(
          url.pathname,
        ) &&
        ["script", "stylesheet", "font", "image", "worker"].includes(
          req.resourceType(),
        )
      )
        return route.continue()
    }
    unexpected.push(`${req.method()} ${req.url()}`)
    return route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  page.setDefaultNavigationTimeout(30000)
  const workspace = page.getByTestId("demo-workspace")
  const guide = page.getByTestId("demo-guide")
  const target = (name: string) => page.locator(`[data-demo-target="${name}"]`)
  const step = (index: number) =>
    expect(guide).toHaveAttribute("data-step", String(index))
  const visit = async (results = false) => {
    await page.goto(`${origin}/exercise?${kind}${results ? "&results" : ""}`)
    const label = mobile ? "模拟演示" : "Demo"
    await expect(workspace.getByText(label, { exact: true })).toBeVisible()
    assert.ok(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
    )
  }
  await visit()
  await step(1)
  await expect(page.getByTestId("demo-tour-tooltip")).toBeVisible()
  const inspectResults = async (inspect: () => Promise<void>) => {
    const checkpoint = () =>
      page.evaluate(() => {
        const key = Object.keys(sessionStorage).find((k) =>
          /:guide:(en|zh)$/.test(k),
        )
        return key && JSON.parse(sessionStorage[key])
      })
    const saved = await checkpoint()
    assert.ok(saved)
    await visit(true)
    await expect(guide).toBeHidden()
    await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
    await inspect()
    await visit()
    assert.deepEqual(await checkpoint(), saved)
  }
  return { page, step, target, inspectResults }
}

async function capture(page: Page, name: string) {
  if (process.env.RESEARCH_DEMO_SHOTS)
    await page.screenshot({
      path: join(tmpdir(), `research-demo-${name}.png`),
      animations: "disabled",
    })
}

/** The overlay highlights actual controls, including the controls inside a native dialog. */
async function guided(page: Page, target: Locator) {
  await expect(target).toHaveAttribute("data-demo-highlight", "")
  await expect(page.getByTestId("demo-tour-tooltip")).toBeVisible()
  await expect(page.locator("mask#demo-tour-mask")).toHaveCount(1)
  await expect(target).toBeInViewport()
  await expect
    .poll(() =>
      target.evaluate((el) => {
        const control = el.getBoundingClientRect()
        const ring = document
          .querySelector(".demo-tour-mask > rect[stroke]")
          ?.getBoundingClientRect()
        if (!ring) return "missing"
        const dx = Math.abs(
          ring.x + ring.width / 2 - control.x - control.width / 2,
        )
        const dy = Math.abs(
          ring.y + ring.height / 2 - control.y - control.height / 2,
        )
        return dx <= 0.5 && dy <= 0.5
          ? "aligned"
          : [el.getAttribute("data-testid") ?? el.className, dx, dy]
      }),
    )
    .toBe("aligned")
}

async function start(page: Page) {
  const input = page.locator("[data-proposal-start-brief]")
  await guided(page, input)
  await expect(input.locator("textarea")).toHaveAttribute("readonly", "")
  await input.locator("button[type=submit]").click()
}

async function openMethods(page: Page) {
  const expand = page.locator("[data-proposal-expand]")
  await expect(page.locator("[data-proposal-review]")).toBeVisible()
  if ((await expand.getAttribute("aria-expanded")) === "false")
    await expand.click()
  await expect(page.locator("[data-proposal-chapter]")).toHaveCount(9)
  await page.locator('[data-proposal-chapter="S7"]').click()
  await expect(page.getByTestId("proposal-chapter-reading")).toBeVisible()
}

async function chooseSample(page: Page, index: number) {
  const sample = page.locator(`[data-sample-passage="${index}"]`)
  await guided(page, sample)
  await sample.click()
}

test("proposal playback, cancellation and a separate completed example", async (t) => {
  const { page, step, target, inspectResults } = await exercise(t, "proposal")
  const back = page.getByTestId("demo-back")
  const skip = page.getByTestId("demo-skip-wait")
  await page.getByTestId("demo-locate").click()
  await expect(
    page.locator("[data-proposal-start-brief] textarea"),
  ).toBeFocused()
  await start(page)
  await guided(page, page.locator("[data-proposal-options]"))
  await page.locator('[data-proposal-option="0"]').click()
  await guided(page, target("send"))
  await page.emulateMedia({ reducedMotion: "no-preference" })
  const message = page.getByRole("textbox", { name: "Example message" })
  const prompt = await message.inputValue()
  assert.ok(prompt)
  await message.fill("Please run a different study")
  await message.press("Enter")
  await expect(page.locator(".rd-explain")).toContainText("follows a script")
  await page.getByRole("button", { name: "Restore example" }).click()
  await expect(message).toHaveValue(prompt)
  await target("send").locator("button[type=submit]").click()
  await expect(skip).toBeVisible()
  await back.click()
  await expect(skip).toBeHidden()
  await step(1)
  await expect(message).toHaveValue(prompt)
  await message.press("Enter")
  await skip.click()
  await step(2)
  await inspectResults(async () => {
    await expect(
      page.getByTestId("proposal-finalization-download"),
    ).toBeVisible()
    await page.locator('[data-demo-result-link="S6"]').click()
    await expect(page.getByTestId("proposal-chapter-reading")).toContainText(
      "2.5 percentage points",
    )
  })
  await step(2)
  await expect(skip).toBeHidden()
  const author = page.getByRole("log").locator('[data-role="user"]')
  await expect(author).toHaveCount(2)
  const pause = page.getByTestId("demo-pause")
  await pause.click()
  await expect(page.getByTestId("demo-guide")).toBeHidden()
  await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
  await page.getByTestId("demo-stage-menu").click()
  await page.locator('[data-demo-stage="3"]').click()
  await pause.click()
  await step(4)
  await expect(author).toHaveCount(0)
  await back.click()
  await step(2)
  await expect(author).toHaveCount(2)
  await back.click()
  await step(1)
  await expect(message).toHaveValue(prompt)
})

test("reopening a chapter keeps unapproved comments, restarting clears them", async (t) => {
  const { page, step } = await exercise(t, "proposal")
  const jump = async () => {
    await page.getByTestId("demo-stage-menu").click()
    await page.locator('[data-demo-stage="3"]').click()
    await step(4)
    await openMethods(page)
  }
  await jump()
  const instructions = page.getByTestId("proposal-annotation-instruction")
  const panel = page.getByTestId("proposal-chapter-ai-panel")
  const rows = panel.locator("[data-annotation-id]")
  const openComments = async () => {
    if (!(await panel.isVisible())) {
      await page
        .getByTestId("proposal-file-dialog")
        .locator("button[aria-expanded=false]")
        .click()
    }
    await expect(panel).toBeVisible()
  }
  for (const id of [0, 1]) {
    await chooseSample(page, id)
    await instructions.fill(`Keep my note ${id}`)
  }
  await page.reload()
  await step(4)
  await openMethods(page)
  await openComments()
  for (const id of [0, 1]) {
    const row = rows.nth(id)
    const button = row.locator("button[aria-expanded]")
    if ((await button.getAttribute("aria-expanded")) === "false")
      await button.click()
    await expect(
      row.getByTestId("proposal-annotation-instruction"),
    ).toHaveValue(`Keep my note ${id}`)
  }
  await page.getByTestId("proposal-annotation-submit").click()
  const choices = page.locator("[data-annotation-candidate-id] [role=checkbox]")
  await expect(choices).toHaveCount(2)
  await page.reload()
  await step(4)
  await openMethods(page)
  await openComments()
  await expect(choices).toHaveCount(2)
  await expect(rows).toHaveCount(2)
  await choices.nth(1).click()
  await page.getByTestId("proposal-annotation-apply").click()
  await expect(page.getByTestId("proposal-file-dialog")).toBeHidden()
  await guided(page, page.locator("[data-proposal-history]"))
  await page.getByTestId("demo-tour-pause").click()
  await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
  await openMethods(page)
  await openComments()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText("Keep my note 1")
  await page.keyboard.press("Escape")
  await page.getByTestId("demo-restart").click()
  await jump()
  await guided(page, page.locator("[data-sample-passage='0']"))
  await page.getByTestId("demo-tour-pause").click()
  await openComments()
  await expect(instructions).toHaveCount(0)
  await expect(page.locator("[data-annotation-id]")).toHaveCount(0)
  await expect(page.getByTestId("proposal-chapter-reading")).toContainText(
    proposalData(false, "time", []).edits[0].quote,
  )
})

test("the approved proof matches the selected priority, methods edits and layout", async (t) => {
  const { page, step, target } = await exercise(t, "proposal")
  const paper = page.getByTestId("proposal-chapter-reading")
  const { edits, chapters } = proposalData(false, "distance", [])
  const showChapter = (id: string) =>
    page.locator(`[data-proposal-chapter="${id}"]`)
  const close = page
    .getByTestId("proposal-file-dialog")
    .locator('[data-slot="dialog-close"]')
  const advance = page.locator("[data-proposal-advance]")
  const final = (id: string) => page.getByTestId(`proposal-finalization-${id}`)
  const submit = page.getByTestId("proposal-review-primary")
  const choose = async (template: string) => {
    await final("choose-template").click()
    const modal = page.getByTestId("proposal-review-dialog")
    await modal.locator(`[data-template-id="${template}"] input`).click()
    await submit.click()
    await expect(submit).toHaveAttribute("type", "button")
    await submit.click()
    await expect(modal).toBeHidden()
  }
  await start(page)
  await guided(page, page.locator("[data-proposal-options]"))
  await page.locator('[data-proposal-option="1"]').click()
  await guided(page, target("send"))
  await target("send").locator("button[type=submit]").click()
  await step(2)
  await guided(page, showChapter("S4"))
  await page.getByTestId("demo-show").click()
  await expect(paper.locator("td")).toHaveText([
    "Late rate",
    "12.5%",
    "10.0%",
    "Fleet distance",
    "120.0 km",
    "121.2 km",
  ])
  await guided(page, close)
  await close.click()
  await guided(page, advance)
  await advance.click()
  await step(3)
  const log = page.getByRole("log")
  await expect(log).toContainText("2.5 percentage points")
  await expect(log.locator(".agent-subagent-unavailable")).toHaveCount(0)
  const disclosure = log.locator("[data-task-id] > [data-agent-disclosure]")
  await guided(page, showChapter("S6"))
  await disclosure.click()
  await expect(log.locator("[data-agent-task-result]")).toHaveCount(0)
  await page.getByTestId("demo-tour-pause").click()
  await disclosure.click()
  await expect(
    log.locator("[data-agent-task-result] .agent-markdown"),
  ).toHaveText(
    "Data reviewer · Distance rose by 1%, so this route provides no evidence of mileage savings.",
  )
  await page.getByTestId("demo-pause").click()
  await guided(page, showChapter("S6"))
  await showChapter("S6").click()
  await expect(paper).toContainText(chapters[5].body.split("\n")[0])
  await close.click()
  await guided(page, advance)
  await advance.click()
  await step(4)
  await openMethods(page)
  await expect(paper).toContainText(edits[0].quote)
  await expect(paper).toContainText(edits[1].quote)
  await chooseSample(page, 0)
  await chooseSample(page, 1)
  const request = page.getByTestId("proposal-annotation-submit")
  await guided(page, request)
  await request.click()
  const choices = page.locator("[data-annotation-candidate-id] [role=checkbox]")
  await expect(choices).toHaveCount(2)
  for (const item of await choices.all()) await expect(item).toBeChecked()
  await choices.nth(1).click()
  await expect(choices.nth(1)).not.toBeChecked()
  await expect(paper).toContainText(edits[0].quote)
  const apply = page.getByTestId("proposal-annotation-apply")
  await guided(page, apply)
  await apply.click()
  await expect(paper).toBeHidden()
  const historyButton = page.locator("[data-proposal-history]")
  await guided(page, historyButton)
  await historyButton.click()
  const history = page.getByTestId("paper-version-history")
  const diff = history.getByTestId("history-text-diff")
  await expect(diff.locator(".monaco-diff-editor")).toBeVisible({
    timeout: 15000,
  })
  await expect(diff).toHaveAttribute("aria-label", `source/${chapters[6].path}`)
  const lines = diff.locator(".view-lines")
  const content = async () =>
    (await lines.allTextContents()).join("").replace(/\s+/g, "")
  for (const s of [edits[0].quote, edits[0].replacement, edits[1].quote]) {
    await expect.poll(content).toContain(s.replace(/\s+/g, ""))
  }
  assert.ok(
    !(await content()).includes(edits[1].replacement.replace(/\s+/g, "")),
  )
  await capture(page, "history")
  await page.keyboard.press("Escape")
  await expect(history).toBeHidden()
  await guided(page, page.locator("[data-proposal-review]"))
  await page.locator("[data-proposal-review]").click()
  await step(5)
  await expect(final("assistant")).toBeDisabled()
  const marks = final("steps").locator(
    "[data-finalization-chapter] .proposal-review-mark",
  )
  await expect(marks).toHaveCount(9)
  await marks.nth(6).click()
  await expect(marks.nth(6)).toHaveAttribute("aria-pressed", "true")
  await target("review-all").click()
  await guided(page, final("choose-template"))
  await expect(final("assistant")).toBeDisabled()
  await choose("formal")
  await guided(page, final("assistant"))
  await final("assistant").click()
  await expect(final("download")).toBeHidden()
  await guided(page, final("open-pdf"))
  await final("open-pdf").click()
  const pages = page.getByTestId("citation-pdf").locator("canvas")
  await expect(pages).toHaveCount(2)
  await expect(pages.first()).toHaveAttribute("data-rendered", "true")
  await guided(page, final("confirm"))
  const pager = page.locator(".cr-pager select")
  await final("confirm").focus()
  await page.keyboard.press("Tab")
  await expect(pager).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(pager).toHaveValue("2")
  await expect(pages.last()).toBeInViewport()
  await expect(pages.last()).toHaveAttribute("data-rendered", "true")
  await capture(page, "proof")
  await guided(page, final("confirm"))
  await final("confirm").click()
  await guided(page, final("download"))
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    final("download").click(),
  ])
  const bytes = await readFile(await download.path())
  const sample = proposalPdf(false, "distance", [0], "formal")
  assert.equal(bytes.toString("ascii", 0, 5), "%PDF-")
  assert.ok(bytes.equals(await readFile(join(root, "public", sample))))
  await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
  await expect(page.getByTestId("demo-complete")).toHaveText("Example complete")
  await expect(page.getByPlaceholder(/^Example complete/)).toBeVisible()
  await choose("reading")
  await expect(page.getByTestId("demo-complete")).toHaveCount(0)
  await expect(final("download")).toBeHidden()
  await page.getByTestId("demo-restart").click()
  await page.reload()
  await step(1)
  await expect(page.getByTestId("demo-back")).toBeDisabled()
  await expect(page.locator("[data-proposal-chapter]")).toHaveCount(0)
})

test("resuming at the same reply restores its highlighted evidence after leaving the inspector", async (t) => {
  const { page, step } = await exercise(t, "rebuttal")
  const pause = page.getByTestId("demo-pause")
  const paper = page.locator("[data-citation-card][data-citation-source=paper]")
  const review = page.locator(
    "[data-citation-card][data-citation-source=review]",
  )
  await page.getByTestId("demo-stage-menu").click()
  await page.locator('[data-demo-stage="2"]').click()
  await step(3)
  await guided(page, paper)
  await paper.click()
  await page.getByTestId("citation-navigate").click()
  await guided(page, review)
  for (const control of [
    page.locator("[data-rebuttal-action=submission]"),
    page.locator(
      "button.rf-icon[aria-expanded][aria-controls]:not(.rf-regenerate)",
    ),
  ]) {
    await pause.click()
    await expect(page.getByTestId("demo-tour-mask")).toHaveCount(0)
    await control.click()
    await expect(review).toHaveCount(0)
    await pause.click()
    await guided(page, review)
  }
})

test("cancelling suggestion playback keeps the notes and publishes only the finished retry", async (t) => {
  const { page, step } = await exercise(t, "rebuttal")
  const id = (name: string) => page.getByTestId(name)
  const discussion = page.locator("[data-rebuttal-action=annotate]")
  const candidates = page.locator("[data-annotation-batch-id]")
  await id("demo-stage-menu").click()
  await page.locator('[data-demo-stage="2"]').click()
  await step(3)
  await id("demo-pause").click()
  await discussion.click()
  await page.locator('[data-sample-passage="0"]').click()
  await id("discussion-comment").fill("Explain the trade-off.")
  await id("discussion-add").click()
  const request = async () => {
    await id("discussion-change").click()
    await id("rebuttal-notes-preview").click()
    await id("rebuttal-notes-send").click()
    await expect(id("rebuttal-selection")).toBeHidden()
    await expect(id("demo-skip-wait")).toBeVisible()
  }
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await request()
  await id("demo-back").click()
  await expect(id("demo-skip-wait")).toBeHidden()
  await page.reload()
  await discussion.click()
  await expect(candidates).toHaveCount(0)
  await expect(id("discussion-item")).toContainText("Explain the trade-off.")
  await request()
  await id("demo-skip-wait").click()
  await discussion.click()
  await expect(candidates).toHaveCount(1)
  await expect(id("discussion-item")).toHaveCount(0)
  await expect(page.getByRole("log").locator('[data-role="user"]')).toHaveCount(
    1,
  )
})

test("mobile review keeps sources intact and requires current checks for assembly", async (t) => {
  const { page, target, step, inspectResults } = await exercise(
    t,
    "rebuttal",
    true,
  )
  const id = (name: string) => page.getByTestId(name)
  const tap = async (node: string | Locator) => {
    const control = typeof node === "string" ? id(node) : node
    await guided(page, control)
    await control.tap()
  }
  const openFiles = page.locator("[data-paper-files-trigger]")
  const closeFiles = page.locator(
    "[data-paper-files-sheet] > button:last-of-type",
  )
  const report = id("rebuttal-review-form").locator("textarea")
  const point = page.locator('[data-flow-node="entry:B-2"]')
  const reply = page.locator('[data-region-id="rebuttal:B-2:response"]')
  const discussion = page.locator("[data-rebuttal-action=annotate]")
  const data = rebuttalData(true)
  const study = data.points.find((p) => p.id === "B.2")!
  const chair = id("rebuttal-chair")
  const primary = id("rebuttal-primary")
  await tap(openFiles)
  await expect(page.locator('[data-flow-node^="report:"]')).toHaveCount(2)
  await tap("rebuttal-add-review")
  await report.fill("请明确适用范围。")
  await expect(id("rebuttal-save-review")).toBeDisabled()
  await tap("rebuttal-insert-review")
  await expect(report).toHaveValue(data.report("B"))
  await tap("rebuttal-save-review")
  await step(2)
  await guided(page, id("rebuttal-stance"))
  await page.locator("[data-stance-option=assertive]").tap()
  await expect(primary).toHaveAttribute("data-action", "analyze")
  await tap(primary)
  await step(3)
  await expect(page.locator("[data-flow-fold]")).toHaveCount(3)
  await expect(page.locator('[data-flow-node^="entry:"]')).toHaveCount(7)
  await expect(point).toHaveAttribute("aria-current", "true")
  await expect(reply).toContainText(data.openings.high)
  await inspectResults(async () => {
    await openFiles.tap()
    await expect(chair).toBeVisible()
    await expect(
      page.locator('[data-flow-node^="entry:"][data-flow-status=done]'),
    ).toHaveCount(7)
    await closeFiles.tap()
    await page.locator('[data-demo-result-link="summary:B"]').tap()
    await expect(id("reviewer-document")).toContainText("审稿人 B")
  })
  await step(3)
  await tap(openFiles)
  await expect(reply).toContainText(data.openings.high)
  const original = await reply.innerText()
  for (const source of ["paper", "review"]) {
    await page.setViewportSize({
      width: 320,
      height: source === "paper" ? 568 : 840,
    })
    const card = page.locator(
      `[data-citation-card][data-citation-source=${source}]`,
    )
    await expect(card).toBeInViewport({ ratio: 0.99 })
    await tap(card)
    const reader = id("rebuttal-citation-reader")
    const mark = reader.locator(`mark[data-active=true][data-source=${source}]`)
    await expect(mark).toBeInViewport()
    await expect(mark).toHaveText(
      source === "review" ? study.question : study.evidence,
    )
    if (source === "review")
      await expect(id("citation-raw")).toContainText(data.report("B"))
    await guided(page, id("citation-navigate"))
    await expect(id("demo-tour-mask").locator("rect[mask]")).toHaveAttribute(
      "fill",
      "rgba(0, 8, 24, 0.23)",
    )
    await expect
      .poll(() =>
        reader.evaluate((root) => {
          const tip = root
            .querySelector('[data-testid="demo-tour-tooltip"]')
            ?.getBoundingClientRect()
          const targets = root.querySelectorAll(
            "mark[data-active=true],.cr-header,[data-slot=dialog-close]",
          )
          if (!tip || targets.length < 3) return false
          return Array.from(targets).every((target) => {
            const rect = target.getBoundingClientRect()
            return (
              tip.left >= rect.right ||
              tip.right <= rect.left ||
              tip.top >= rect.bottom ||
              tip.bottom <= rect.top
            )
          })
        }),
      )
      .toBe(true)
    await capture(page, `citation-${source}`)
    await tap("citation-navigate")
    await expect(reader).toBeHidden()
  }
  await tap(discussion)
  for (const i of [0, 1]) {
    await chooseSample(page, i)
    await expect(id("discussion-comment")).toHaveValue(study.edits[i].note)
    await tap("discussion-add")
  }
  await expect(id("discussion-item")).toHaveCount(2)
  await tap("discussion-send")
  await expect(id("rebuttal-selection")).toBeHidden()
  await expect(reply).toHaveText(original, { useInnerText: true })
  await tap(discussion)
  await expect(id("discussion-item")).toHaveCount(2)
  await tap("discussion-change")
  await tap("rebuttal-notes-preview")
  await tap("rebuttal-notes-send")
  await expect(reply).toHaveText(original, { useInnerText: true })
  await tap(discussion)
  await tap(page.locator("[data-annotation-batch-id]"))
  const suggestions = id("rebuttal-notes-candidate")
  await expect(suggestions).toHaveCount(2)
  await expect(id("rebuttal-notes-apply")).toBeDisabled()
  for (const i of [0, 1]) {
    const item = suggestions.nth(i)
    await expect(item.locator("input")).not.toBeChecked()
    await expect(item).toContainText(study.edits[i].replacement)
  }
  await tap(suggestions.first().locator("input"))
  await tap("rebuttal-notes-apply")
  await tap("rebuttal-notes-close")
  await expect(reply).toContainText(study.edits[0].replacement)
  await expect(reply).toContainText(study.edits[1].quote)
  await expect(reply).not.toContainText(study.edits[1].replacement)
  await expect(point).toHaveAttribute("data-flow-status", "check")
  await tap("rebuttal-check")
  await expect(point).toHaveAttribute("data-flow-status", "done")
  await step(4)
  await tap(target("remaining"))
  await step(5)
  const checked = page.locator(
    '[data-flow-node^="entry:"][data-flow-status=done]',
  )
  const summaries = page.locator('[data-flow-node^="summary:"]')
  await expect(checked).toHaveCount(7)
  await expect(summaries).toHaveCount(3)
  await expect(id("reviewer-document")).toContainText(
    study.edits[0].replacement,
  )
  await expect(chair).toHaveCount(0)
  await expect(primary).toHaveAttribute("data-action", "chair")
  await tap(primary)
  await expect(chair).toContainText("尊敬的领域主席")
  await page.reload()
  await expect(id("demo-complete")).toHaveText("示例已完成")
  await openFiles.tap()
  await expect(chair).toContainText("尊敬的领域主席")
  await capture(page, "chair")
  await point.focus()
  await page.keyboard.press("Enter")
  await expect(reply).toContainText(study.edits[0].replacement)
  await page.locator("[data-rebuttal-action=edit-reply]").tap()
  const editor = id("rebuttal-region-editor").locator("textarea")
  await editor.fill(`${await editor.inputValue()}\n\n此结论仅适用于本次回放。`)
  await page.locator("[data-rebuttal-action=save]").tap()
  await expect(point).toHaveAttribute("data-flow-status", "check")
  await expect(checked).toHaveCount(6)
  await expect(summaries).toHaveCount(2)
  await expect(
    page.locator('[data-flow-node="summary:B"],[data-flow-node="chair"]'),
  ).toHaveCount(0)
  await expect(id("demo-tour-mask")).toBeVisible()
  await id("demo-tour-pause").tap()
  await closeFiles.tap()
  await expect(id("demo-complete")).toHaveCount(0)
  await id("demo-restart").tap()
  await tap(openFiles)
  await tap("rebuttal-add-review")
  await expect(report).toHaveValue(data.report("B"))
})
