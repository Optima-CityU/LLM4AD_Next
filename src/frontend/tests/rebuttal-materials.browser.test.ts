import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const workspaceId = "00000000-0000-4000-8000-000000000001"
const sourceId = "00000000-0000-4000-8000-000000000002"
const base = "/api/v1/llm4ad/papers"
const workspaceUrl = `${base}/workspaces/${workspaceId}`
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "rebuttal-materials-"))
  const app = await transformWithEsbuild(
    `
    import { createRoot } from "react-dom/client"
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
    import { OpenAPI } from "@/client"
    import { usePaperWorkspace } from "@/hooks/usePapers"
    import RebuttalMaterials from "@/components/Paper/RebuttalMaterials"
    import { RebuttalAddReport } from "@/components/Paper/RebuttalEditing"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE = location.origin
    OpenAPI.TOKEN = "fixture"
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
    function Fixture(){
      const {data:workspace}=usePaperWorkspace("${workspaceId}")
      if(!workspace) return null
      return <header style={{position:"relative",display:"flex",height:80,alignItems:"center",justifyContent:"flex-end",paddingInline:16,background:"var(--card)"}}>
        <RebuttalMaterials workspace={workspace} mainPath={workspace.rebuttal_context.paper_metadata?.source_path}
          onHistory={()=>window.action("history")}
          onReport={id=>window.action("review",id)} onOpenSource={path=>window.action("source",path)} />
        <RebuttalAddReport workspace={workspace}/>
      </header>
    }
    createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><Fixture/></QueryClientProvider>)
  `,
    "materials-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: { alias: { "@": `${root}/src`, "@docs": `${root}/../../docs` } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
      i18next react-i18next @tanstack/react-query radix-ui @radix-ui/react-popover
      @radix-ui/react-portal react-markdown remark-gfm remark-math rehype-katex lucide-react axios sonner`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "materials-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0materials-fixture" : undefined,
        load: (id) => (id === "\0materials-fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__materials__", (_request, response) => {
            response.setHeader("content-type", "text/html")
            response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <main style="max-width:1094px;margin-left:auto"><div id="root"></div><div id="canvas" style="height:60vh"></div></main>
            <script type="module" src="/fixture.tsx"></script>`)
          })
        },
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

const upload = (name: string, text: string) => ({
  name,
  buffer: Buffer.from(text),
  mimeType: "text/plain",
})
async function fixture(
  t: TestContext,
  mode: "desktop" | "narrow" | "empty" | "ambiguous" = "desktop",
) {
  const narrow = mode === "narrow"
  const page = await browser.newPage({
    viewport: { width: narrow ? 320 : 1440, height: 900 },
    locale: narrow ? "zh-CN" : "en-US",
  })
  t.after(() => page.close())
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  const events: string[][] = []
  await page.exposeFunction("action", (...args: string[]) => {
    events.push(args)
  })
  if (narrow)
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () =>
        document.documentElement.classList.add("dark"),
      )
    })
  const active = mode === "empty" ? null : sourceId
  const state = {
    id: workspaceId,
    mode: "manuscript",
    active_source_version_id: active,
    workflow_available: false,
    source_versions: active
      ? [
          {
            id: active,
            workspace_id: workspaceId,
            version: 2,
            source_kind: "source_bundle",
            filename: "bundle.zip",
            content_hash: "source-hash",
            manifest: [
              "Appendix.md",
              "paper.md",
              "project_context/train.csv",
              "empty/.llm4ad-directory",
            ],
          },
        ]
      : [],
    rebuttal_context: {
      paper_metadata:
        mode === "ambiguous" || !active
          ? null
          : {
              source_path: "paper.md",
              source_version_id: active,
              title: "Paper",
              authors: [],
            },
    },
    reviews: [
      {
        id: "old",
        source_version_id: "old-source",
        reviewer_label: "Old",
        title: "Old report",
      },
      {
        id: "original",
        source_version_id: sourceId,
        reviewer_label: "R1",
        title: "R1-Review.md",
      },
    ],
  }
  const posts: { path: string; body: Record<string, unknown> }[] = []
  const batches: { paths: string[]; text: string[] }[] = []
  const deletions: unknown[] = []
  function publish(paths: string[]) {
    const id = `00000000-0000-4000-8000-00000000000${state.source_versions.length + 3}`
    for (const review of state.reviews)
      if (review.source_version_id === state.active_source_version_id)
        review.source_version_id = id
    const next = {
      id,
      workspace_id: workspaceId,
      version: state.source_versions.length + 2,
      source_kind: "source_bundle",
      filename: "bundle.zip",
      content_hash: id,
      manifest: paths,
    }
    state.active_source_version_id = id
    state.source_versions.push(next)
    return next
  }
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) {
      errors.push(url.origin)
      return route.abort()
    }
    const path = url.pathname
    if (!path.startsWith("/api/")) return route.continue()
    if (request.method() === "GET" && path === workspaceUrl)
      return route.fulfill({ json: state })
    const sourceUrl = `${base}/source-versions/${state.active_source_version_id}`
    const paths =
      state.source_versions.find((v) => v.id === state.active_source_version_id)
        ?.manifest ?? []
    if (request.method() === "POST" && path === `${workspaceUrl}/sources`) {
      const form = await new Response(
        new Uint8Array(request.postDataBuffer()!),
        {
          headers: { "Content-Type": request.headers()["content-type"] },
        },
      ).formData()
      const batch = {
        paths: form.getAll("relative_paths").map(String),
        text: await Promise.all(
          form.getAll("files").map((item) => (item as File).text()),
        ),
      }
      batches.push(batch)
      return route.fulfill({ json: publish([...paths, ...batch.paths]) })
    }
    if (request.method() === "DELETE" && path === `${sourceUrl}/path`) {
      const body = request.postDataJSON()
      deletions.push(body)
      publish(paths.filter((p) => p !== body.path))
      return route.fulfill({ status: 204 })
    }
    if (request.method() === "POST" && path === `${sourceUrl}/reviews`) {
      const body = request.postDataJSON()
      posts.push({ path, body })
      const review = {
        id: `new-${posts.length}`,
        source_version_id: state.active_source_version_id!,
        title: body.title,
        reviewer_label: body.reviewer_label,
      }
      state.reviews.push(review)
      return route.fulfill({ json: review })
    }
    errors.push(`${request.method()} ${path}`)
    return route.abort()
  })
  await page.goto(`${origin}/__materials__`)
  const trigger = page.getByTestId("rebuttal-materials")
  const shelf = page.getByTestId("rebuttal-materials-panel")
  const dialog = page.locator(".ar-files-dialog")
  const open = async () => {
    if ((await trigger.getAttribute("aria-expanded")) !== "true")
      await trigger.click()
    await expect(shelf).toBeVisible()
  }
  await expect(trigger).toBeVisible()
  return {
    page,
    trigger,
    shelf,
    dialog,
    open,
    events,
    posts,
    batches,
    deletions,
    state,
    publish,
  }
}

test("The shelf overlays the canvas and routes only active files, reviews and history", async (t) => {
  const { page, trigger, shelf, open, events, batches, posts, deletions } =
    await fixture(t)
  const bounds = await page.locator("#canvas").boundingBox()
  await expect(trigger).toHaveAccessibleName("Materials 4")
  await open()
  await expect(shelf.getByRole("heading", { level: 3 })).toHaveText([
    "Manuscript 1",
    "Supplementary files 2",
    "Original reviews 1",
  ])
  assert.deepEqual(await page.locator("#canvas").boundingBox(), bounds)
  await expect.poll(async () => (await shelf.boundingBox())?.width).toBe(1074)
  await expect(shelf.locator("[data-material-path]")).toHaveCount(3)
  await expect(shelf.getByRole("button", { name: /^Remove / })).toHaveCount(2)
  await expect(shelf.locator("[data-material-review]")).toHaveCount(1)
  if (process.env.REBUTTAL_SCREENSHOTS)
    await page.screenshot({
      path: "/tmp/ar-flow-files.png",
      animations: "disabled",
    })
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await open()
  await shelf.locator('[data-material-path="paper.md"]').click()
  await open()
  await shelf
    .locator('[data-material-path="project_context/train.csv"]')
    .click()
  await open()
  await shelf.locator('[data-material-review="original"]').click()
  await open()
  await shelf.getByRole("button", { name: "Version history" }).click()
  await expect
    .poll(() => events)
    .toEqual([
      ["source", "paper.md"],
      ["source", "project_context/train.csv"],
      ["review", "original"],
      ["history"],
    ])
  assert.deepEqual([...batches, ...posts, ...deletions], [])
})

test("A supplementary upload retains original bytes and removes only the confirmed active path", async (t) => {
  const { page, open, shelf, dialog, state, batches, deletions, posts } =
    await fixture(t)
  await open()
  await shelf.getByTestId("rebuttal-import-supplement").click()
  await dialog
    .locator('input[type="file"]:not([webkitdirectory])')
    .setInputFiles(upload("paper.md", "supplement"))
  await dialog.getByRole("button", { name: "Upload Selected Files" }).click()
  await expect(dialog).toHaveCount(0)
  assert.equal(batches.length, 1)
  const { paths, text } = batches[0]
  assert.deepEqual(text, ["supplement"])
  assert.match(paths[0], /^project_context\/[^/]+\/paper\.md$/)
  assert.equal(state.source_versions[0].manifest.includes(paths[0]), false)
  await open()
  const remove = shelf.getByRole("button", {
    name: `Remove ${paths[0]}`,
    exact: true,
  })
  await remove.click()
  await expect(dialog).toContainText(paths[0])
  await page.keyboard.press("Escape")
  await expect(remove).toBeFocused()
  assert.equal(deletions.length, 0)
  await remove.click()
  await dialog.getByRole("button", { name: "Remove file" }).click()
  await expect(dialog).toHaveCount(0)
  assert.deepEqual(deletions, [{ path: paths[0] }])
  assert.deepEqual(
    state.source_versions.at(-1)?.manifest,
    state.source_versions[0].manifest,
  )
  assert.equal(posts.length, 0)
})

test("Materials lists the original review after manual entry without a review upload action", async (t) => {
  const { page, open, shelf, posts, batches, events } = await fixture(t)
  await open()
  await expect(shelf.getByTestId("rebuttal-import-review")).toHaveCount(0)
  await expect(shelf.getByTestId("rebuttal-add-review")).toHaveCount(0)
  await expect(shelf.getByTestId("rebuttal-import-supplement")).toBeVisible()
  await page.keyboard.press("Escape")
  await page.getByTestId("rebuttal-add-review").click()
  const dialog = page.getByRole("dialog", { name: "Add reviewer feedback" })
  const save = dialog.getByRole("button", { name: "Save review" })
  await dialog.getByLabel("Reviewer label").fill(" R2 ")
  const body = dialog.getByLabel("Reviewer feedback", { exact: true })
  await body.fill("  ")
  await expect(save).toBeDisabled()
  await body.fill("Please clarify the baseline.")
  await expect(save).toBeEnabled()
  assert.deepEqual(posts, [])
  await save.click()
  await expect(dialog).toHaveCount(0)
  await open()
  const original = shelf.locator('[data-material-review="new-1"]')
  await expect(original).toHaveText("R2")
  await original.click()
  await expect.poll(() => events).toEqual([["review", "new-1"]])
  assert.deepEqual(posts, [
    {
      path: `${base}/source-versions/${sourceId}/reviews`,
      body: {
        reviewer_label: "R2",
        title: null,
        source_system: "manual",
        content: "Please clarify the baseline.",
      },
    },
  ])
  assert.deepEqual(batches, [])
})

test("Add Review previews pasted text until explicit confirmation and ignores dropped files", async (t) => {
  const { page, posts, batches, events } = await fixture(t)
  const add = page.getByTestId("rebuttal-add-review")
  await expect(add).toHaveText("Add Review")
  await add.click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0)
  await expect(dialog).not.toContainText(/\.txt|\.md|import a review/i)
  const save = dialog.getByRole("button", { name: "Save review" })
  const body = dialog.getByLabel("Reviewer feedback", { exact: true })
  const title = dialog.getByLabel("Review title (optional)")
  const label = dialog.getByLabel("Reviewer label")
  await body.evaluate((el) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(["Ignored review"], "review.md"))
    for (const type of ["dragover", "drop"])
      el.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer }))
  })
  await expect(body).toHaveValue("")
  await expect(title).toHaveValue("")
  await expect(save).toBeDisabled()
  const content = "## R2 🧪\n\nWhat was held out? <img src=x onerror=alert(1)>"
  await page.context().grantPermissions(["clipboard-write"], { origin })
  await page.evaluate((text) => navigator.clipboard.writeText(text), content)
  await body.press("Control+v")
  await expect(body).toHaveValue(content)
  const preview = dialog.getByTestId("rebuttal-live-preview")
  await expect(preview.getByRole("heading")).toHaveText("R2 🧪")
  await expect(preview).toContainText("What was held out?")
  await expect(preview.locator("img")).toHaveCount(0)
  await expect(title).toHaveValue("")
  await title.fill("Validation")
  await label.fill("  ")
  await expect(save).toBeDisabled()
  await label.fill(" R2 ")
  await expect(save).toBeEnabled()
  await page.keyboard.press("Escape")
  await expect(add).toBeFocused()
  await add.click()
  await expect(body).toHaveValue(content)
  await expect(title).toHaveValue("Validation")
  await expect(label).toHaveValue(" R2 ")
  assert.deepEqual([...posts, ...batches, ...events], [])
  if (process.env.REBUTTAL_SCREENSHOTS)
    await page.screenshot({
      path: "/tmp/ar-flow-files-review.png",
      animations: "disabled",
    })
  await save.click()
  await expect(dialog).toHaveCount(0)
  assert.deepEqual(posts, [
    {
      path: `${base}/source-versions/${sourceId}/reviews`,
      body: {
        reviewer_label: "R2",
        title: "Validation",
        content,
        source_system: "manual",
      },
    },
  ])
  assert.deepEqual([...batches, ...events], [])
})

test("A denied review save preserves the manual draft without a fallback upload", async (t) => {
  const { page, posts, batches, events } = await fixture(t)
  const path = `${base}/source-versions/${sourceId}/reviews`
  let attempts = 0
  await page.route(`${origin}${path}`, (route) => {
    attempts++
    return route.fulfill({ status: 403, json: { detail: "Author required" } })
  })
  await page.getByTestId("rebuttal-add-review").click()
  const dialog = page.getByRole("dialog")
  const body = dialog.getByLabel("Reviewer feedback", { exact: true })
  await dialog.getByLabel("Reviewer label").fill("R3")
  await body.fill("Private review")
  await dialog.getByRole("button", { name: "Save review" }).click()
  await expect(dialog.getByRole("alert")).toHaveText(
    "Failed to add reviewer feedback",
  )
  await expect(body).toHaveValue("Private review")
  await expect(body).toBeEditable()
  assert.equal(attempts, 1)
  assert.deepEqual([...posts, ...batches, ...events], [])
})

for (const change of ["source version", "content hash", "primary file"]) {
  test(`Add Review blocks manual save after a change to the ${change}`, async (t) => {
    const { page, posts, batches, state, publish } = await fixture(t)
    await page.getByTestId("rebuttal-add-review").click()
    const dialog = page.getByRole("dialog")
    const body = dialog.getByLabel("Reviewer feedback", { exact: true })
    await dialog.getByLabel("Reviewer label").fill("R3")
    await body.fill("Review text")
    if (change === "content hash")
      state.source_versions[0].content_hash = "different"
    else if (change === "primary file")
      state.rebuttal_context.paper_metadata!.source_path = "Appendix.md"
    else publish(["paper.md"])
    const save = dialog.getByRole("button", { name: "Save review" })
    await save.click()
    await expect(dialog.getByRole("alert")).toContainText("source has changed")
    await expect(save).toBeDisabled()
    await expect(body).toHaveValue("Review text")
    assert.deepEqual([...posts, ...batches], [])
  })
}

test("A source change before deletion requires a new selection", async (t) => {
  const { open, shelf, dialog, publish, deletions } = await fixture(t)
  await open()
  await shelf.getByRole("button", { name: "Remove Appendix.md" }).click()
  publish(["paper.md", "Appendix.md"])
  await dialog.getByRole("button", { name: "Remove file" }).click()
  await expect(dialog.getByRole("alert")).toContainText("source has changed")
  await expect(
    dialog.getByRole("button", { name: "Remove file" }),
  ).toBeDisabled()
  assert.deepEqual(deletions, [])
})

test("A newly selected primary file cannot be deleted from a stale shelf", async (t) => {
  const { open, shelf, dialog, state, deletions } = await fixture(t)
  await open()
  await shelf.getByRole("button", { name: "Remove Appendix.md" }).click()
  state.rebuttal_context.paper_metadata!.source_path = "Appendix.md"
  await dialog.getByRole("button", { name: "Remove file" }).click()
  await expect
    .poll(
      async () => (await dialog.getByRole("alert").count()) || deletions.length,
    )
    .toBe(1)
  assert.deepEqual(deletions, [])
  await expect(dialog.getByRole("alert")).toContainText("source has changed")
})

test("A changed source blocks supplement upload before sending any bytes", async (t) => {
  const { open, shelf, dialog, publish, batches } = await fixture(t)
  await open()
  await shelf.getByTestId("rebuttal-import-supplement").click()
  await dialog
    .locator('input[type="file"]:not([webkitdirectory])')
    .setInputFiles(upload("details.md", "Additional data"))
  publish(["paper.md", "new.md"])
  await dialog.getByRole("button", { name: "Upload Selected Files" }).click()
  await expect(dialog.getByRole("alert")).toContainText("source has changed")
  assert.deepEqual(batches, [])
})

test("An empty workspace only enables the initial source upload", async (t) => {
  const { page, open, shelf, dialog, batches, posts } = await fixture(
    t,
    "empty",
  )
  await expect(page.getByTestId("rebuttal-add-review")).toBeDisabled()
  await open()
  await expect(shelf.getByTestId("rebuttal-import-review")).toHaveCount(0)
  await expect(shelf.getByTestId("rebuttal-import-supplement")).toHaveCount(0)
  await shelf.getByTestId("rebuttal-import-paper").click()
  await dialog
    .locator('input[type="file"]:not([webkitdirectory])')
    .setInputFiles(upload("main.md", "Initial"))
  await dialog.getByRole("button", { name: "Upload Selected Files" }).click()
  await expect(dialog).toHaveCount(0)
  assert.deepEqual(batches, [{ paths: ["main.md"], text: ["Initial"] }])
  assert.deepEqual(posts, [])
})

test("An ambiguous legacy bundle keeps potential originals read-only until identification", async (t) => {
  const { open, shelf, events } = await fixture(t, "ambiguous")
  await open()
  await expect(shelf.getByRole("button", { name: /^Remove / })).toHaveCount(1)
  await expect(shelf).toContainText("Main file not identified")
  await expect(shelf.getByRole("button", { name: /assistant/i })).toHaveCount(0)
  assert.deepEqual(events, [])
})

test("Chinese dark mode at 320px keeps groups and the review dialog within the viewport", async (t) => {
  const { page, open, shelf, posts, batches } = await fixture(t, "narrow")
  await expect(page.getByTestId("rebuttal-add-review")).toHaveText(
    "添加 Review",
  )
  await open()
  await expect(shelf).toContainText("审稿原文")
  const fits = async () =>
    page.evaluate(() =>
      [
        ...document.querySelectorAll(
          ".ar-files-panel,.ar-files-group,.ar-files-dialog",
        ),
      ].every(
        (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          el.getBoundingClientRect().right <= innerWidth + 1 &&
          el.getBoundingClientRect().left >= -1,
      ),
    )
  await expect.poll(fits).toBe(true)
  if (process.env.REBUTTAL_SCREENSHOTS)
    await page.screenshot({
      path: "/tmp/ar-flow-files-narrow.png",
      animations: "disabled",
    })
  await expect(shelf.getByTestId("rebuttal-import-review")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.getByTestId("rebuttal-add-review").click()
  const dialog = page.getByRole("dialog", { name: "录入审稿人意见" })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0)
  await expect(dialog).not.toContainText(/导入|\.txt|\.md/)
  const body = dialog.getByLabel("审稿意见", { exact: true })
  await dialog.getByLabel("审稿人标识").fill("R2")
  await dialog.getByLabel("意见标题（可选）").fill("对照实验")
  const save = dialog.getByRole("button", { name: "保存意见" })
  await body.fill(" ")
  await expect(save).toBeDisabled()
  await body.fill("请补充对照实验。")
  await expect(save).toBeEnabled()
  await dialog.locator('[data-rebuttal-view="preview"]').click()
  await expect(dialog.getByTestId("rebuttal-live-preview")).toContainText(
    "请补充对照实验。",
  )
  await expect
    .poll(() => dialog.evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1)
  assert.equal(posts.length, 0)
  await save.click()
  await expect(dialog).toHaveCount(0)
  assert.deepEqual(
    posts.map((p) => p.body),
    [
      {
        content: "请补充对照实验。",
        title: "对照实验",
        reviewer_label: "R2",
        source_system: "manual",
      },
    ],
  )
  assert.deepEqual(batches, [])
})
