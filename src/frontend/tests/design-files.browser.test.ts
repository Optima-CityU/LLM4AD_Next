import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "design-files-"))
  const app = await transformWithEsbuild(
    `
    import { createRoot } from "react-dom/client"
    import { useState } from "react"
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
    import { OpenAPI } from "@/client"
    import { ThemeProvider } from "@/components/theme-provider"
    import AutoDesignFileBrowser from "@/components/AutoDesign/AutoDesignFileBrowser"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE = location.origin
    OpenAPI.TOKEN = "fixture"
    const client = new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}})
    function Fixture(){
      const [props, change] = useState({sessionId:"s1", area:location.hash==="#references"?"references":"draft", busy:false, disabled:false})
      const [path,setPath] = useState(null)
      window.changeProps = next=>change(previous=>({...previous,...next}))
      return <AutoDesignFileBrowser {...props} projectPath="pkg" selectedPath={path} onSelectedPathChange={setPath}
        onDirtyChange={value=>window.dirty=value}
        onAsk={text=>{window.asks.push(text);return window.accept}} />
    }
    window.refresh=()=>client.invalidateQueries({queryKey:["autodesign"]})
    window.asks=[]
    window.accept=true
    createRoot(document.getElementById("root")).render(<ThemeProvider attribute="class" forcedTheme={navigator.language==="zh-CN"?"dark":"light"}><QueryClientProvider client={client}><Fixture/></QueryClientProvider></ThemeProvider>)
  `,
    "design-files-fixture.tsx",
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
      i18next react-i18next @tanstack/react-query radix-ui react-resizable-panels
      react-markdown remark-gfm lucide-react axios sonner next-themes @monaco-editor/react monaco-editor`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "design-files-fixture",
        resolveId: (id) =>
          id === "/fixture.tsx" ? "\0design-files-fixture" : undefined,
        load: (id) => (id === "\0design-files-fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__files__", (_req, res) => {
            res.setHeader("content-type", "text/html")
            res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <div id="root" style="height:100dvh;max-width:900px;margin:auto"></div><script type="module" src="/fixture.tsx"></script>`)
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

const first = "pkg/search.txt"
const second = "pkg/参数.txt"
const content = "😀 intro\r\nsame\r\nsame\r\n值 = 42\nlast"

async function fixture(
  t: TestContext,
  mode: "normal" | "narrow" | "references" = "normal",
) {
  const narrow = mode === "narrow"
  const page = await browser.newPage({
    viewport: { width: narrow ? 320 : 1280, height: 820 },
    locale: narrow ? "zh-CN" : "en-US",
  })
  page.setDefaultTimeout(7000)
  const errors: string[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on("pageerror", (error) => errors.push(error.message))
  const files: Record<string, { content: string; revision: string }> = {
    [first]: { content, revision: "a".repeat(64) },
    [second]: { content: "budget = 123\n", revision: "b".repeat(64) },
  }
  const reads: string[] = []
  const writes: unknown[] = []
  const state = { fail: "", hold: undefined as Promise<void> | undefined }
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) {
      errors.push(url.origin)
      return route.abort()
    }
    if (!url.pathname.startsWith("/api/")) return route.continue()
    const area = mode === "references" ? "references" : "draft"
    const path = url.searchParams.get("path") ?? ""
    if (url.pathname.endsWith("/files"))
      return route.fulfill({
        json: {
          area,
          files: [...Object.keys(files), "other/hidden.txt"].map((path) => ({
            path,
            size: 10,
          })),
        },
      })
    if (url.pathname.endsWith("/file")) {
      const target =
        request.method() === "PUT" ? request.postDataJSON().path : path
      const file = files[target]
      if (request.method() === "GET") {
        reads.push(target)
        assert.equal(url.searchParams.get("area"), area)
        await state.hold
        if (state.fail === path || !file)
          return route.fulfill({ status: 404, json: { detail: "not found" } })
      } else if (request.method() === "PUT") {
        const body = request.postDataJSON()
        writes.push(body)
        if (body.revision !== file.revision)
          return route.fulfill({ status: 409, json: {} })
        file.content = body.content
        file.revision = "saved"
      } else errors.push(request.method())
      const lines = file.content.trimEnd().split(/\r?\n/).length
      return route.fulfill({
        json: {
          area,
          path: target,
          ...file,
          editable: area === "draft",
          start_line: 1,
          end_line: lines,
          total_lines: lines,
        },
      })
    }
    errors.push(request.url())
    return route.abort()
  })
  await page.goto(
    `${origin}/__files__${mode === "references" ? "#references" : ""}`,
  )
  await expect(page.locator("pre").filter({ hasText: "intro" })).toBeVisible()
  const by = (id: string) => page.getByTestId(`design-files-${id}`)
  const open = () => by("comments").click()
  const asks = () =>
    page.evaluate(() => Reflect.get(window, "asks") as string[])
  const props = (changes: Record<string, unknown>) =>
    page.evaluate(
      (changes) => Reflect.get(window, "changeProps")(changes),
      changes,
    )
  return { page, by, open, asks, props, state, reads, writes, files }
}

async function selectText(page: Page, start: number, end: number) {
  const source = page.getByTestId("design-files-source")
  await source.focus()
  await source.evaluate(
    (el, [start, end]) => {
      ;(el as HTMLTextAreaElement).setSelectionRange(start, end)
    },
    [start, end],
  )
  await page.getByTestId("design-files-comment").focus()
}

async function add(page: Page, comment: string, start = 0, end = 2) {
  await selectText(page, start, end)
  await page.getByTestId("design-files-comment").fill(comment)
  await page.getByTestId("design-files-add").click()
}

test("batch preview and discussion keep exact Unicode, CRLF, revision and path across drafts", async (t) => {
  const { page, by, open, asks, reads, writes } = await fixture(t)
  await open()
  await expect(by("file").locator("option")).toHaveCount(2)
  const normalized = content.replaceAll("\r\n", "\n")
  await add(
    page,
    "Second occurrence",
    normalized.lastIndexOf("same"),
    normalized.indexOf("last"),
  )
  await add(page, "Review header")
  await page.keyboard.press("Escape")
  await open()
  await expect(by("item")).toHaveCount(2)
  await by("file").selectOption(second)
  await add(page, "Confirm budget", 0, 6)
  await by("item").nth(1).getByTestId("design-files-delete").click()
  await by("item").first().getByTestId("design-files-edit").click()
  await by("edit-comment").fill("Review only this occurrence")
  await by("update").click()
  await by("question").fill("How do these interact?")
  if (process.env.DESIGN_FILE_SCREENSHOTS)
    await page.screenshot({ path: "/tmp/design-files-notes.png" })
  await by("preview").click()
  const prompt = (await by("prompt").textContent())!
  assert.ok(prompt.includes("same\r\n值 = 42\n"))
  assert.ok(prompt.includes("Lines 3–4"))
  assert.ok(prompt.includes(first) && prompt.includes(second))
  assert.ok(prompt.includes("a".repeat(64)) && prompt.includes("b".repeat(64)))
  assert.ok(
    prompt.includes("Review only this occurrence") &&
      !prompt.includes("Review header"),
  )
  assert.ok(prompt.includes("How do these interact?"))
  assert.deepEqual(await asks(), [])
  reads.length = 0
  await by("send").click()
  await expect(by("dialog")).toBeHidden()
  assert.deepEqual(await asks(), [prompt])
  assert.deepEqual([...new Set(reads)].sort(), [first, second])
  assert.deepEqual(writes, [])
  await open()
  // The shared composer owns dispatch. Staging alone must preserve the batch.
  await expect(by("item")).toHaveCount(2)
  await expect(by("item").first()).toContainText("Review only this occurrence")
  await expect(by("question")).toHaveValue("How do these interact?")
})

test("an unseen file change blocks the whole batch until the author reselects the passage", async (t) => {
  const { page, by, open, asks, files } = await fixture(t)
  await open()
  await add(page, "Keep this comment")
  await by("file").selectOption(second)
  await add(page, "And this one", 0, 6)
  await by("preview").click()
  files[first].revision = "new-revision"
  files[first].content = `${content}\nAnother line`
  await by("send").click()
  await expect(by("item")).toHaveCount(2)
  await expect(by("item").first()).toContainText("out of date")
  await expect(by("item").last()).not.toContainText("out of date")
  assert.deepEqual(await asks(), [])
  await by("preview").click()
  await expect(by("send")).toBeDisabled()
  await by("back").click()
  await by("reselect").first().click()
  await expect(by("source")).toHaveValue(/Another line/)
  await expect(by("comment")).toHaveValue("Keep this comment")
  await expect(by("add")).toBeDisabled()
  await selectText(page, 0, 2)
  await by("add").click()
  await by("preview").click()
  await by("send").click()
  await expect(by("dialog")).toBeHidden()
  const accepted = await asks()
  assert.equal(accepted.length, 1)
  assert.match(accepted[0], /new-revision/)
  assert.match(accepted[0], /Keep this comment/)
  assert.match(accepted[0], /And this one/)
})

test("failed reads and refused handoffs keep the exact batch, with a fresh read on retry", async (t) => {
  const { page, by, open, asks, state, reads } = await fixture(t)
  await open()
  await add(page, "Review it")
  await by("question").fill("Why?")
  await by("preview").click()
  const prompt = await by("prompt").textContent()
  state.fail = first
  await by("send").click()
  await expect(page.getByRole("alert")).toContainText("Could not verify")
  assert.deepEqual(await asks(), [])
  await expect(by("item")).toHaveCount(1)
  await expect(by("question")).toHaveValue("Why?")
  state.fail = ""
  await page.evaluate(() => Reflect.set(window, "accept", false))
  await by("preview").click()
  await by("send").click()
  await expect(page.getByRole("alert")).toContainText("did not accept")
  assert.deepEqual(await asks(), [prompt])
  await page.keyboard.press("Escape")
  await expect(by("dialog")).toBeHidden()
  await open()
  await expect(by("item")).toHaveCount(1)
  await by("preview").click()
  await page.evaluate(() => Reflect.set(window, "accept", true))
  reads.length = 0
  await by("send").click()
  await expect(by("dialog")).toBeHidden()
  assert.deepEqual(await asks(), [prompt, prompt])
  assert.ok(reads.includes(first))
})

for (const mode of ["busy", "close", "session"] as const) {
  test(`a delayed check cannot send after ${mode} and double clicks cannot duplicate it`, async (t) => {
    const { page, by, open, asks, state, reads, props } = await fixture(t)
    await open()
    await add(page, "Review it")
    await by("preview").click()
    let release!: () => void
    state.hold = new Promise((resolve) => {
      release = resolve
    })
    reads.length = 0
    await by("send").evaluate((button) => {
      if (!(button instanceof HTMLButtonElement)) throw Error("missing button")
      button.click()
      button.click()
    })
    await expect.poll(() => reads.length).toBe(1)
    const response = page.waitForResponse((r) =>
      new URL(r.url()).pathname.endsWith("/s1/file"),
    )
    if (mode === "busy") {
      await props({ busy: true })
      await expect(page.getByRole("alert")).toContainText("Wait until")
    } else {
      if (mode === "session") await props({ sessionId: "s2" })
      else await page.keyboard.press("Escape")
      await expect(by("dialog")).toBeHidden()
    }
    release()
    await (await response).finished()
    if (mode === "busy") {
      await props({ busy: false })
      await expect(by("send")).toBeEnabled()
      await by("back").click()
    } else await open()
    await expect(by("item")).toHaveCount(mode === "session" ? 0 : 1)
    assert.deepEqual(await asks(), [])
  })
}

test("real Monaco diff compares the captured original with local edits and keeps save revision-guarded", async (t) => {
  const { page, by, open, asks, writes, files } = await fixture(t)
  await open()
  await add(page, "Keep saved revision")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Edit source" }).click()
  const code = page.locator(".monaco-editor .view-lines").first()
  await expect(code).toContainText("intro", { timeout: 15000 })
  await code.click()
  await page.keyboard.press("Control+a")
  await page.keyboard.insertText("local replacement")
  await expect(by("changes")).toBeVisible()
  await open()
  await expect(by("source")).toHaveCount(0)
  await expect(by("dialog")).toContainText("Save or discard")
  await by("preview").click()
  await expect(by("send")).toBeDisabled()
  await page.keyboard.press("Escape")
  await by("changes").click()
  const diff = by("diff")
  await expect(diff.locator(".monaco-diff-editor")).toBeVisible({
    timeout: 15000,
  })
  await expect(diff).toContainText("local")
  await expect(diff).toContainText("intro")
  if (process.env.DESIGN_FILE_SCREENSHOTS)
    await page.screenshot({ path: "/tmp/design-files-diff.png" })
  await page.keyboard.press("Escape")
  await expect(diff).toHaveCount(0)
  await page.getByRole("button", { name: "Preview" }).click()
  await expect(
    page.locator("pre").filter({ hasText: "local replacement" }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(by("changes")).toHaveCount(0)
  assert.equal(files[first].content, "local replacement")
  assert.deepEqual(writes, [
    { path: first, revision: "a".repeat(64), content: "local replacement" },
  ])
  await open()
  await expect(by("item")).toContainText("out of date")
  assert.deepEqual(await asks(), [])
})

test("references keep their read-only preview and have no discussion, diff or save actions", async (t) => {
  const { page, by, asks, writes } = await fixture(t, "references")
  await expect(by("comments")).toHaveCount(0)
  await expect(by("changes")).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "View source" })).toBeVisible()
  assert.deepEqual(await asks(), [])
  assert.deepEqual(writes, [])
})

test("Chinese dark mode at 320px allows keyboard selection, preview and Escape with focus return", async (t) => {
  const { page, by, open } = await fixture(t, "narrow")
  await expect(by("comments")).toContainText("批注")
  await open()
  await by("source").focus()
  await page.keyboard.press("Shift+ArrowRight")
  await by("comment").fill("核对这一处")
  await by("add").click()
  await expect(by("item").locator("pre")).toHaveText("😀")
  await expect(by("item")).toContainText("第 1 行")
  const overflow = () =>
    by("dialog").evaluate((el) => el.scrollWidth - el.clientWidth)
  assert.equal(await overflow(), 0)
  if (process.env.DESIGN_FILE_SCREENSHOTS)
    await page.screenshot({ path: "/tmp/design-files-narrow.png" })
  await by("preview").click()
  await expect(by("prompt")).toContainText("核对这一处")
  await expect(by("send")).toBeInViewport()
  assert.equal(await overflow(), 0)
  await page.keyboard.press("Escape")
  await expect(by("comments")).toBeFocused()
  assert.equal(
    await page.evaluate(() => document.body.scrollWidth - window.innerWidth),
    0,
  )
})

test("an upstream edit during local work never replaces the diff base, resend revision or dirty buffer", async (t) => {
  const { page, by, writes, files } = await fixture(t)
  await page.getByRole("button", { name: "Edit source" }).click()
  const code = page.locator(".monaco-editor .view-lines").first()
  await expect(code).toContainText("intro", { timeout: 15000 })
  await code.click()
  await page.keyboard.press("Control+a")
  await page.keyboard.insertText("my draft")
  await expect(by("changes")).toBeVisible()
  files[first] = { content: "remote update", revision: "new server revision" }
  await page.evaluate(() => Reflect.get(window, "refresh")())
  await expect(page.locator("[data-slot=alert]")).toContainText(
    "another editor",
  )
  await by("changes").click()
  await expect(by("diff")).toContainText("intro")
  await expect(by("diff")).toContainText("my")
  await expect(by("diff")).not.toContainText("remote")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  assert.deepEqual(writes, [
    { path: first, revision: "a".repeat(64), content: "my draft" },
  ])
  await expect(by("changes")).toBeVisible()
  await page.getByRole("button", { name: "Discard edits and reload" }).click()
  await expect(by("changes")).toHaveCount(0)
  await expect(code).toContainText("remote")
})

test("a poll during selection never rebinds a typed note to a new revision", async (t) => {
  const { page, by, open, files, props, asks } = await fixture(t)
  await open()
  await selectText(page, 0, 2)
  await by("comment").fill("Emoji")
  await expect(by("add")).toBeEnabled()
  files[first].revision = "fresh"
  await page.evaluate(() => Reflect.get(window, "refresh")())
  await expect(by("add")).toBeDisabled()
  await expect(by("comment")).toHaveValue("Emoji")
  await selectText(page, 0, 2)
  await by("add").click()
  await props({ disabled: true })
  await by("preview").click()
  await expect(by("send")).toBeDisabled()
  await expect(by("prompt")).toContainText("fresh")
  assert.deepEqual(await asks(), [])
})

test("a narrow split on a desktop uses the pane width and keeps the file controls reachable", async (t) => {
  const { page, by } = await fixture(t)
  await page.locator("#root").evaluate((el) => {
    el.style.maxWidth = "330px"
  })
  const nav = page.locator(".design-files section").first()
  await expect
    .poll(() => nav.evaluate((el) => el.getBoundingClientRect().width))
    .toBeGreaterThan(280)
  await expect(by("comments")).toBeInViewport()
  assert.equal(
    await page
      .locator(".design-files")
      .evaluate((el) => el.scrollWidth - el.clientWidth),
    0,
  )
  await page.getByText("参数.txt", { exact: true }).click()
  await expect(page.locator("pre").filter({ hasText: "budget" })).toBeVisible()
  await by("comments").click()
  await expect(by("file")).toHaveValue(second)
})
